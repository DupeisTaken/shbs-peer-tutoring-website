import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";

const {
  frozenFlagEvidenceMock,
  reconsiderSessionFlagMock,
  syncPunishmentRemovalMock,
  getFeaturesMock,
  managementNotificationRecipientsMock,
  notifyUsersMock,
  withAutomaticRecoveryCheckpointMock,
  withRecoveryDeliverySourceMock,
  maybeAwardExcuseRedCardMock,
  reconcileExcuseAutoRedCardOnRevocationMock,
} = vi.hoisted(() => ({
  frozenFlagEvidenceMock: vi.fn(async () => false),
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
  maybeAwardExcuseRedCardMock: vi.fn(async () => ({
    redCardAwarded: false,
    removedByDiscipline: false,
    totalExcusedCount: 1,
    canonicalTuteeId: "tutee-1",
  })),
  reconcileExcuseAutoRedCardOnRevocationMock: vi.fn(async () => 0),
}));

vi.mock("~/server/crew/flags", () => ({
  frozenFlagEvidence: frozenFlagEvidenceMock,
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

vi.mock("~/server/recovery/checkpoint-context", () => ({
  withAutomaticRecoveryCheckpoint: withAutomaticRecoveryCheckpointMock,
}));

vi.mock("~/server/recovery/delivery-effects", () => ({
  withRecoveryDeliverySource: withRecoveryDeliverySourceMock,
}));

vi.mock("~/server/session-planning/tutee-excuse", () => ({
  maybeAwardExcuseRedCard: maybeAwardExcuseRedCardMock,
  reconcileExcuseAutoRedCardOnRevocation:
    reconcileExcuseAutoRedCardOnRevocationMock,
}));

import {
  IMPORTED_DECIDED_WARNING_BLOCKER,
  IMPORTED_PENDING_WARNING_BLOCKER,
  buildAttendanceCorrectionOverlapWhere,
  correctAttendance,
  planAttendanceAutoCardReconciliation,
} from "./attendance";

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
  pairingId: string;
  planningCohortId: string | null;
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
  durationMin?: number;
  shFactor?: number;
  shCount?: number;
  updatedAt: Date;
  tutees: {
    tuteeId: string;
    status: "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
    absenceReason: string | null;
    tutee: { englishName: string };
  }[];
  cards: CardFixture[];
  flags: {
    id: string;
    state: string;
    expected: number;
    observed: number;
  }[];
  planningCohort?: { startMin: number; endMin: number } | null;
  timeSlot?: { startMin: number; endMin: number } | null;
  pairing?: { startMin: number; endMin: number; subject?: string } | null;
};

function makeSessionFixture(
  overrides?: Partial<SessionFixture>,
): SessionFixture {
  return {
    id: "sess-1",
    mergeGroupId: null,
    pairingId: "pairing-1",
    planningCohortId: null,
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

function makeHarness(
  sessions: SessionFixture[],
  requestedId?: string,
  options?: {
    cohortExcuse?: { id: string } | null;
  },
) {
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
    sessionTuteeExcuse: {
      findFirst: vi.fn(async () => options?.cohortExcuse ?? null),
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

  it("allows 00:00–00:00 on non-held corrections with pairing-scoped overlap checks, preserves 1x planned credit on unexcused no-show, and rejects 00:00–00:00 when held", async () => {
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
    // No colliding session on the same pairing (a session on a distinct pairing does not match).
    tx.session.findFirst.mockResolvedValue(null);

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
    expect(tx.session.findFirst).toHaveBeenCalledWith({
      where: {
        tutorId: "tutor-1",
        id: { notIn: ["sess-1"] },
        date: {
          gte: new Date("2026-10-10T00:00:00.000Z"),
          lt: new Date("2026-10-11T00:00:00.000Z"),
        },
        pairingId: { in: ["pairing-1"] },
      },
      select: { id: true },
    });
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

describe("correctAttendance excuse auto-red-card reconciliation (#1362)", () => {
  it("revokes excess excuse-linked RED card BEFORE creating the session-linked unexcused RED card and syncing removal on EXCUSED_ABSENT -> UNEXCUSED_ABSENT", async () => {
    const order: string[] = [];
    const session = makeSessionFixture({
      planningCohortId: "cohort-3",
      pairing: { startMin: 900, endMin: 960, subject: "AP Physics" },
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "EXCUSED_ABSENT",
          absenceReason: "Sick",
          tutee: { englishName: "Alice Tutee" },
        },
      ],
    });
    const { db, tx } = makeHarness([session], undefined, {
      cohortExcuse: { id: "excuse-3" },
    });
    reconcileExcuseAutoRedCardOnRevocationMock.mockImplementationOnce(
      async () => {
        order.push("revoke-excuse-card");
        return 1;
      },
    );
    tx.disciplinaryCard.create.mockImplementationOnce(async () => {
      order.push("create-unexcused-card");
      return { id: "card-unexcused" };
    });
    syncPunishmentRemovalMock.mockImplementationOnce(async () => {
      order.push("sync-removal");
    });

    await correctAttendance(
      db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "No valid doctor note",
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

    expect(order).toEqual([
      "revoke-excuse-card",
      "create-unexcused-card",
      "sync-removal",
    ]);
    expect(reconcileExcuseAutoRedCardOnRevocationMock).toHaveBeenCalledWith(
      tx,
      {
        tuteeId: "tutee-1",
        revokedExcuseId: "excuse-3",
        reason: "Attendance correction: No valid doctor note",
        now: expect.any(Date) as Date,
        excludeCohortId: "cohort-3",
        excludeBlockKey: undefined,
        skipRemovalReviewNotice: true,
      },
    );
    expect(tx.disciplinaryCard.create).toHaveBeenCalledTimes(1);
    expect(maybeAwardExcuseRedCardMock).not.toHaveBeenCalled();
  });

  it("revokes excess excuse-linked RED cards before syncPunishmentRemoval on EXCUSED_ABSENT -> PRESENT and on tutorStatus -> TUTOR_ABSENT", async () => {
    for (const transition of ["PRESENT", "TUTOR_ABSENT"] as const) {
      vi.clearAllMocks();
      const order: string[] = [];
      const session = makeSessionFixture({
        planningCohortId: "cohort-3",
        tutees: [
          {
            tuteeId: "tutee-1",
            status: "EXCUSED_ABSENT",
            absenceReason: "Family trip",
            tutee: { englishName: "Alice Tutee" },
          },
        ],
      });
      const { db, tx } = makeHarness([session], undefined, {
        cohortExcuse: { id: "excuse-3" },
      });
      reconcileExcuseAutoRedCardOnRevocationMock.mockImplementationOnce(
        async () => {
          order.push("revoke-excuse-card");
          return 1;
        },
      );
      syncPunishmentRemovalMock.mockImplementationOnce(async () => {
        order.push("sync-removal");
      });

      await correctAttendance(
        db,
        {
          id: "sess-1",
          expectedUpdatedAt,
          reason:
            transition === "PRESENT"
              ? "Tutee actually attended"
              : "Tutor cancelled",
          date: baseDate,
          startMin: 900,
          endMin: 960,
          tutorStatus: transition === "TUTOR_ABSENT" ? "TUTOR_ABSENT" : "PRESENT",
          tutorAbsentReason: transition === "TUTOR_ABSENT" ? "Illness" : null,
          comments: null,
          online: false,
          actualRoomId: "room-1",
          ratingPreparedness: transition === "PRESENT" ? 5 : null,
          ratingParticipation: transition === "PRESENT" ? 5 : null,
          ratingUnderstanding: transition === "PRESENT" ? 5 : null,
          ratingBehavior: transition === "PRESENT" ? 5 : null,
          ratingProgress: transition === "PRESENT" ? 5 : null,
          tutees: [
            {
              tuteeId: "tutee-1",
              status: transition === "PRESENT" ? "PRESENT" : "EXCUSED_ABSENT",
              absenceReason: null,
            },
          ],
        },
        { id: "admin-1" },
      );

      expect(order).toEqual(["revoke-excuse-card", "sync-removal"]);
      expect(reconcileExcuseAutoRedCardOnRevocationMock).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          tuteeId: "tutee-1",
          revokedExcuseId: "excuse-3",
          excludeCohortId: "cohort-3",
          skipRemovalReviewNotice: true,
        }),
      );
      expect(tx.disciplinaryCard.create).not.toHaveBeenCalled();
      expect(maybeAwardExcuseRedCardMock).not.toHaveBeenCalled();
    }
  });

  it("revokes excess excuse-linked RED cards even when a legacy non-cohort EXCUSED_ABSENT session is corrected to PRESENT", async () => {
    const session = makeSessionFixture({
      planningCohortId: null,
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "EXCUSED_ABSENT",
          absenceReason: "Legacy excused",
          tutee: { englishName: "Alice Tutee" },
        },
      ],
    });
    const { db, tx } = makeHarness([session]);

    await correctAttendance(
      db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Actually attended",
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
        tutees: [
          {
            tuteeId: "tutee-1",
            status: "PRESENT",
            absenceReason: null,
          },
        ],
      },
      { id: "admin-1" },
    );

    expect(reconcileExcuseAutoRedCardOnRevocationMock).toHaveBeenCalledWith(
      tx,
      {
        tuteeId: "tutee-1",
        revokedExcuseId: "session:sess-1",
        reason: "Attendance correction: Actually attended",
        now: expect.any(Date) as Date,
        excludeCohortId: undefined,
        excludeBlockKey: "block:sess-1",
        skipRemovalReviewNotice: true,
      },
    );
  });

  it("evaluates maybeAwardExcuseRedCard inside recovery delivery scope on PRESENT/UNEXCUSED_ABSENT -> EXCUSED_ABSENT when a cohort excuse row exists and DISCIPLINE is enabled", async () => {
    const order: string[] = [];
    const session = makeSessionFixture({
      planningCohortId: "cohort-3",
      pairing: { startMin: 900, endMin: 960, subject: "AP Chemistry" },
      cards: [
        {
          id: "card-unexcused",
          tuteeId: "tutee-1",
          source: "AUTO",
          reviewStatus: "VALID",
        },
      ],
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "UNEXCUSED_ABSENT",
          absenceReason: null,
          tutee: { englishName: "Alice Tutee" },
        },
      ],
    });
    const { db, tx } = makeHarness([session], undefined, {
      cohortExcuse: { id: "excuse-3" },
    });
    tx.disciplinaryCard.updateMany.mockImplementationOnce(async () => {
      order.push("invalidate-unexcused-card");
      return { count: 1 };
    });
    maybeAwardExcuseRedCardMock.mockImplementationOnce(async () => {
      order.push("maybe-award-excuse-card");
      return {
        redCardAwarded: true,
        removedByDiscipline: false,
        totalExcusedCount: 3,
        canonicalTuteeId: "tutee-1",
      };
    });
    syncPunishmentRemovalMock.mockImplementationOnce(async () => {
      order.push("sync-removal");
    });

    await correctAttendance(
      db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Excuse approved on review",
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
            status: "EXCUSED_ABSENT",
            absenceReason: "Doctor note",
          },
        ],
      },
      { id: "admin-1" },
    );

    expect(order).toEqual([
      "invalidate-unexcused-card",
      "maybe-award-excuse-card",
      "sync-removal",
    ]);
    expect(maybeAwardExcuseRedCardMock).toHaveBeenCalledWith(tx, {
      excuseId: "excuse-3",
      cohortId: "cohort-3",
      tuteeId: "tutee-1",
      subjectLabel: "AP Chemistry",
      now: expect.any(Date) as Date,
      deferRemovalSync: true,
    });
    expect(withRecoveryDeliverySourceMock).toHaveBeenCalledWith(
      tx,
      { entity: "Session", recordId: "sess-1" },
      expect.any(Function),
    );
    expect(reconcileExcuseAutoRedCardOnRevocationMock).not.toHaveBeenCalled();
  });

  it("skips maybeAwardExcuseRedCard when DISCIPLINE is disabled or editing comments on an already EXCUSED_ABSENT session, and evaluates it with excuseId:null + sessionId when no cohort excuse row exists", async () => {
    // 1. DISCIPLINE disabled
    getFeaturesMock.mockResolvedValue({
      DISCIPLINE: false,
      CREW: true,
      SERVICE_HOURS: true,
    });
    const session1 = makeSessionFixture({
      planningCohortId: "cohort-3",
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "PRESENT",
          absenceReason: null,
          tutee: { englishName: "Alice Tutee" },
        },
      ],
    });
    const h1 = makeHarness([session1], undefined, {
      cohortExcuse: { id: "excuse-3" },
    });
    await correctAttendance(
      h1.db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Excused",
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
            status: "EXCUSED_ABSENT",
            absenceReason: "Sick",
          },
        ],
      },
      { id: "admin-1" },
    );
    expect(maybeAwardExcuseRedCardMock).not.toHaveBeenCalled();

    // 2. Comments-only edit on already EXCUSED_ABSENT session
    vi.clearAllMocks();
    getFeaturesMock.mockResolvedValue({
      DISCIPLINE: true,
      CREW: true,
      SERVICE_HOURS: true,
    });
    const session2 = makeSessionFixture({
      planningCohortId: "cohort-3",
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "EXCUSED_ABSENT",
          absenceReason: "Sick",
          tutee: { englishName: "Alice Tutee" },
        },
      ],
    });
    const h2 = makeHarness([session2], undefined, {
      cohortExcuse: { id: "excuse-3" },
    });
    await correctAttendance(
      h2.db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Fix note",
        date: baseDate,
        startMin: 900,
        endMin: 960,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Typo fixed",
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
            status: "EXCUSED_ABSENT",
            absenceReason: "Sick",
          },
        ],
      },
      { id: "admin-1" },
    );
    expect(reconcileExcuseAutoRedCardOnRevocationMock).not.toHaveBeenCalled();
    expect(maybeAwardExcuseRedCardMock).not.toHaveBeenCalled();

    // 3. No cohort excuse row (both cohort session without excuse row and non-cohort session)
    vi.clearAllMocks();
    const h3 = makeHarness([session1], undefined, { cohortExcuse: null });
    await correctAttendance(
      h3.db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Admin granted excuse without self-excuse row",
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
            status: "EXCUSED_ABSENT",
            absenceReason: "Hospital",
          },
        ],
      },
      { id: "admin-1" },
    );
    expect(maybeAwardExcuseRedCardMock).toHaveBeenCalledWith(h3.tx, {
      excuseId: null,
      cohortId: "cohort-3",
      sessionId: "sess-1",
      excludeBlockKey: undefined,
      tuteeId: "tutee-1",
      subjectLabel: "Tutoring",
      now: expect.any(Date) as Date,
      deferRemovalSync: true,
    });

    // 4. Non-cohort session (planningCohortId: null) passes excludeBlockKey
    vi.clearAllMocks();
    const legacySession = makeSessionFixture({
      planningCohortId: null,
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "PRESENT",
          absenceReason: null,
          tutee: { englishName: "Alice Tutee" },
        },
      ],
    });
    const h4 = makeHarness([legacySession]);
    await correctAttendance(
      h4.db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Retroactive excuse on non-cohort session",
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
            status: "EXCUSED_ABSENT",
            absenceReason: "Doctor note",
          },
        ],
      },
      { id: "admin-1" },
    );
    expect(maybeAwardExcuseRedCardMock).toHaveBeenCalledWith(h4.tx, {
      excuseId: null,
      cohortId: null,
      sessionId: "sess-1",
      excludeBlockKey: "block:sess-1",
      tuteeId: "tutee-1",
      subjectLabel: "Tutoring",
      now: expect.any(Date) as Date,
      deferRemovalSync: true,
    });
  });

  it("preserves stored durationMin, shFactor, and shCount on comment-only edits of 00:00–00:00 no-show sessions even if pairing fallback duration changed", async () => {
    const noShowSession = makeSessionFixture({
      startMin: 0,
      endMin: 0,
      durationMin: 0,
      shFactor: 1,
      shCount: 1,
      timeSlot: null,
      planningCohort: null,
      pairing: { startMin: 930, endMin: 1005, subject: "Chemistry" }, // later resized to 75m (1.5h)
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "UNEXCUSED_ABSENT",
          absenceReason: null,
          tutee: { englishName: "Alice Tutee" },
        },
      ],
    });
    const { db, tx } = makeHarness([noShowSession]);

    await correctAttendance(
      db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Fix typo in comment only",
        date: baseDate,
        startMin: 0,
        endMin: 0,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Fixed typo.",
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

    const updateArg = (
      tx.session.update.mock.calls[0] as unknown[] | undefined
    )?.[0] as
      | { data: { durationMin: number; shFactor: number; shCount: number } }
      | undefined;
    expect(updateArg?.data).toMatchObject({
      durationMin: 0,
      shFactor: 1,
      shCount: 1,
    });
  });

  it("projects a deferred absence once and preserves manual invalidation across siblings", () => {
    const input = {
      tuteeId: "tutee-1",
      nextTutorStatus: "PRESENT" as const,
      nextTuteeStatus: "UNEXCUSED_ABSENT" as const,
      disciplineEnabled: true,
      beforeSessions: [makeSessionFixture()],
      excusedAbsencesPerRedCard: 3,
      otherEffectiveExcusedCount: 0,
      validAutoExcuseCards: [],
    };
    expect(planAttendanceAutoCardReconciliation(input).addedRed).toBe(0);
    const reviewed = { ...input, releasingSubmissionHold: true };
    expect(planAttendanceAutoCardReconciliation(reviewed).addedRed).toBe(1);
    expect(
      planAttendanceAutoCardReconciliation({
        ...reviewed,
        disciplineEnabled: false,
      }).addedRed,
    ).toBe(0);
    const sibling = makeSessionFixture({
      id: "sibling",
      cards: [
        {
          id: "appealed",
          tuteeId: "tutee-1",
          source: "AUTO",
          reviewStatus: "INVALID",
          reviewNote: "Appeal upheld",
        },
      ],
    });
    expect(
      planAttendanceAutoCardReconciliation({
        ...reviewed,
        beforeSessions: [...input.beforeSessions, sibling],
      }),
    ).toMatchObject({ invalidateIds: [], addedRed: 0 });
  });

  it("planAttendanceAutoCardReconciliation projects excuse revocation, unexcused swap, and post-reinstatement cap accurately", () => {
    const excusedSession = makeSessionFixture({
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "EXCUSED_ABSENT",
          absenceReason: "Sick",
          tutee: { englishName: "Alice" },
        },
      ],
    });
    const validExcuseCard = {
      id: "card-exc-3",
      excuseId: "exc-3",
      createdAt: new Date("2026-10-09T00:00:00Z"),
    };

    // EXCUSED_ABSENT -> UNEXCUSED_ABSENT swaps 1 excuse card for 1 session card (net 0)
    const swapPlan = planAttendanceAutoCardReconciliation({
      tuteeId: "tutee-1",
      nextTutorStatus: "PRESENT",
      nextTuteeStatus: "UNEXCUSED_ABSENT",
      disciplineEnabled: true,
      beforeSessions: [excusedSession],
      excusedAbsencesPerRedCard: 3,
      otherEffectiveExcusedCount: 2,
      validAutoExcuseCards: [validExcuseCard],
      cohortExcuseId: "exc-3",
    });
    expect(swapPlan).toEqual({
      unexcusedInvalidateIds: [],
      createUnexcusedCard: true,
      excuseInvalidateIds: ["card-exc-3"],
      createExcuseCard: false,
      invalidateIds: ["card-exc-3"],
      addedRed: 1,
    });

    // PRESENT -> EXCUSED_ABSENT respects post-reinstatement cap (already has 1 valid excuse card for 3 excuses)
    const presentSession = makeSessionFixture({
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "PRESENT",
          absenceReason: null,
          tutee: { englishName: "Alice" },
        },
      ],
    });
    const cappedPlan = planAttendanceAutoCardReconciliation({
      tuteeId: "tutee-1",
      nextTutorStatus: "PRESENT",
      nextTuteeStatus: "EXCUSED_ABSENT",
      disciplineEnabled: true,
      beforeSessions: [presentSession],
      excusedAbsencesPerRedCard: 3,
      otherEffectiveExcusedCount: 2,
      validAutoExcuseCards: [validExcuseCard],
      cohortExcuseId: "exc-new",
      alreadyAwardedForCohortExcuse: false,
    });
    expect(cappedPlan.createExcuseCard).toBe(false);
    expect(cappedPlan.addedRed).toBe(0);
  });
});

describe("correctAttendance 00:00–00:00 overlap symmetry (#1386)", () => {
  it("rejects moving a 00:00–00:00 cohort record onto another date that already has a saved session for the same pairing (no cohort carveout across dates)", async () => {
    const zeroSession = makeSessionFixture({
      planningCohortId: "cohort-mon",
      pairingId: "pairing-1",
      date: new Date("2026-10-12T00:00:00.000Z"),
      startMin: 0,
      endMin: 0,
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "UNEXCUSED_ABSENT",
          absenceReason: null,
          tutee: { englishName: "Alice Tutee" },
        },
      ],
    });
    const { db, tx } = makeHarness([zeroSession]);
    tx.session.findFirst.mockResolvedValue({ id: "tuesday-sess" } as never);

    await expect(
      correctAttendance(
        db,
        {
          id: "sess-1",
          expectedUpdatedAt,
          reason: "Move to Tuesday",
          date: new Date("2026-10-13T00:00:00.000Z"),
          startMin: 0,
          endMin: 0,
          tutorStatus: "PRESENT",
          tutorAbsentReason: null,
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
              status: "UNEXCUSED_ABSENT",
              absenceReason: null,
            },
          ],
        },
        { id: "admin-1" },
      ),
    ).rejects.toThrow(
      "This correction overlaps another saved attendance block for the tutor.",
    );

    expect(tx.session.findFirst).toHaveBeenCalledWith({
      where: {
        tutorId: "tutor-1",
        id: { notIn: ["sess-1"] },
        date: {
          gte: new Date("2026-10-13T00:00:00.000Z"),
          lt: new Date("2026-10-14T00:00:00.000Z"),
        },
        pairingId: { in: ["pairing-1"] },
      },
      select: { id: true },
    });
  });

  it("rejects moving a held cohort session onto another date that already has a 00:00–00:00 record for the same pairing (symmetric predicate)", async () => {
    const heldSession = makeSessionFixture({
      planningCohortId: "cohort-mon",
      pairingId: "pairing-1",
      date: new Date("2026-10-12T00:00:00.000Z"),
      startMin: 900,
      endMin: 960,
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
    tx.session.findFirst.mockResolvedValue({ id: "tuesday-zero-sess" } as never);

    await expect(
      correctAttendance(
        db,
        {
          id: "sess-1",
          expectedUpdatedAt,
          reason: "Move held session to Tuesday",
          date: new Date("2026-10-13T00:00:00.000Z"),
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
    ).rejects.toThrow(
      "This correction overlaps another saved attendance block for the tutor.",
    );

    expect(tx.session.findFirst).toHaveBeenCalledWith({
      where: {
        tutorId: "tutor-1",
        id: { notIn: ["sess-1"] },
        date: {
          gte: new Date("2026-10-13T00:00:00.000Z"),
          lt: new Date("2026-10-14T00:00:00.000Z"),
        },
        OR: [
          { startMin: { lt: 960 }, endMin: { gt: 900 } },
          {
            startMin: 0,
            endMin: 0,
            pairingId: { in: ["pairing-1"] },
          },
        ],
      },
      select: { id: true },
    });
  });

  it("keeps same-day cohort carveout on !dateChanged, includes all merged pairings, and skips overlap checks on in-place edits (!timeChanged)", async () => {
    const sameDayCohortZero = buildAttendanceCorrectionOverlapWhere({
      tutorId: "tutor-1",
      excludeSessionIds: ["sess-1", "sess-2"],
      date: baseDate,
      dateChanged: false,
      startMin: 0,
      endMin: 0,
      pairingIds: ["pairing-1", "pairing-2"],
      planningCohortId: "cohort-1",
    });
    expect(sameDayCohortZero).toEqual({
      tutorId: "tutor-1",
      id: { notIn: ["sess-1", "sess-2"] },
      date: {
        gte: new Date("2026-10-10T00:00:00.000Z"),
        lt: new Date("2026-10-11T00:00:00.000Z"),
      },
      pairingId: { in: ["pairing-1", "pairing-2"] },
      OR: [{ planningCohortId: null }, { planningCohortId: "cohort-1" }],
    });

    const sameDayCohortHeld = buildAttendanceCorrectionOverlapWhere({
      tutorId: "tutor-1",
      excludeSessionIds: ["sess-1"],
      date: baseDate,
      dateChanged: false,
      startMin: 900,
      endMin: 960,
      pairingIds: ["pairing-1"],
      planningCohortId: "cohort-1",
    });
    expect(sameDayCohortHeld).toEqual({
      tutorId: "tutor-1",
      id: { notIn: ["sess-1"] },
      date: {
        gte: new Date("2026-10-10T00:00:00.000Z"),
        lt: new Date("2026-10-11T00:00:00.000Z"),
      },
      OR: [
        { startMin: { lt: 960 }, endMin: { gt: 900 } },
        {
          startMin: 0,
          endMin: 0,
          pairingId: { in: ["pairing-1"] },
          OR: [{ planningCohortId: null }, { planningCohortId: "cohort-1" }],
        },
      ],
    });

    // In-place edit on 00:00–00:00 (!timeChanged) skips overlap check completely
    const inPlaceZero = makeSessionFixture({
      startMin: 0,
      endMin: 0,
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "UNEXCUSED_ABSENT",
          absenceReason: null,
          tutee: { englishName: "Alice Tutee" },
        },
      ],
    });
    const { db, tx } = makeHarness([inPlaceZero]);
    tx.session.findFirst.mockResolvedValue({ id: "legacy-overlap" } as never);
    await correctAttendance(
      db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Update comment only",
        date: baseDate,
        startMin: 0,
        endMin: 0,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Edited in place",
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
            status: "UNEXCUSED_ABSENT",
            absenceReason: null,
          },
        ],
      },
      { id: "admin-1" },
    );
    expect(tx.session.findFirst).not.toHaveBeenCalled();
  });

  it("evaluates sibling submission holds, locks session-flag:* in sorted order, reconsiders flagged siblings, and distinguishes pending vs decided imported blockers", async () => {
    const primary = makeSessionFixture({
      id: "sess-b-primary",
      mergeGroupId: "sess-b-primary",
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "PRESENT",
          absenceReason: null,
          tutee: { englishName: "Alice Tutee" },
        },
      ],
      flags: [],
    });
    const sibling = makeSessionFixture({
      id: "sess-a-sibling",
      mergeGroupId: "sess-b-primary",
      tutees: [
        {
          tuteeId: "tutee-2",
          status: "PRESENT",
          absenceReason: null,
          tutee: { englishName: "Bob Tutee" },
        },
      ],
      flags: [
        {
          id: "flag-sibling-hold",
          state: "PENDING",
          expected: -1,
          observed: -1,
        },
      ],
    });
    const baseInput = {
      id: "sess-b-primary",
      expectedUpdatedAt,
      reason: "Clarify notes",
      date: baseDate,
      startMin: 900,
      endMin: 960,
      tutorStatus: "PRESENT" as const,
      tutorAbsentReason: null,
      comments: "Note only",
      online: false,
      actualRoomId: "room-1",
      ratingPreparedness: 5,
      ratingParticipation: 5,
      ratingUnderstanding: 5,
      ratingBehavior: 5,
      ratingProgress: 5,
      tutees: [
        { tuteeId: "tutee-1", status: "PRESENT" as const, absenceReason: null },
        { tuteeId: "tutee-2", status: "PRESENT" as const, absenceReason: null },
      ],
    };

    // 1. Comment-only edit with refreshPatrol keeps primary at 0 credit, locks both
    // session-flag:* keys in canonical sorted order, and refreshes sibling with source:"patrol".
    const h1 = makeHarness([primary, sibling]);
    await correctAttendance(h1.db, baseInput, { id: "admin-1" }, { refreshPatrol: true });
    const lockKeys = h1.tx.$executeRaw.mock.calls
      .map((call) => {
        const key = (call as unknown[])[1];
        return typeof key === "string" ? key : "";
      })
      .filter((key) => key.startsWith("session-flag:"));
    expect(lockKeys).toEqual([
      "session-flag:sess-a-sibling",
      "session-flag:sess-b-primary",
    ]);
    const primaryUpdate = h1.tx.session.update.mock.calls.find(
      (call) =>
        ((call as unknown[])[0] as { where: { id: string } }).where.id ===
        "sess-b-primary",
    );
    expect(
      (
        (primaryUpdate as unknown[] | undefined)?.[0] as
          | { data: { shFactor: number; shCount: number } }
          | undefined
      )?.data,
    ).toMatchObject({ shFactor: 0, shCount: 0 });
    expect(reconsiderSessionFlagMock).toHaveBeenNthCalledWith(
      1,
      h1.tx,
      "sess-b-primary",
      { source: "patrol" },
    );
    expect(reconsiderSessionFlagMock).toHaveBeenNthCalledWith(
      2,
      h1.tx,
      "sess-a-sibling",
      { source: "patrol" },
    );

    // 2. Evidence-changing edit with native sibling hold clears both primary and sibling flags.
    vi.clearAllMocks();
    frozenFlagEvidenceMock.mockResolvedValue(false);
    const h2 = makeHarness([primary, sibling]);
    await correctAttendance(
      h2.db,
      { ...baseInput, endMin: 990 },
      { id: "admin-1" },
    );
    expect(reconsiderSessionFlagMock).toHaveBeenNthCalledWith(
      1,
      h2.tx,
      "sess-b-primary",
    );
    expect(reconsiderSessionFlagMock).toHaveBeenNthCalledWith(
      2,
      h2.tx,
      "sess-a-sibling",
    );

    // 3. Frozen pending sibling warning uses pending blocker copy; frozen decided
    // sibling warning uses terminal blocker copy.
    vi.clearAllMocks();
    frozenFlagEvidenceMock.mockResolvedValue(true);
    const h3 = makeHarness([primary, sibling]);
    await expect(
      correctAttendance(h3.db, { ...baseInput, endMin: 990 }, { id: "admin-1" }),
    ).rejects.toThrow(IMPORTED_PENDING_WARNING_BLOCKER);

    const decidedSibling = {
      ...sibling,
      flags: [
        {
          id: "flag-sibling-warned",
          state: "WARNED",
          expected: -1,
          observed: -1,
        },
      ],
    };
    const h4 = makeHarness([primary, decidedSibling]);
    await expect(
      correctAttendance(h4.db, { ...baseInput, endMin: 990 }, { id: "admin-1" }),
    ).rejects.toThrow(IMPORTED_DECIDED_WARNING_BLOCKER);

    // 4. Post-lock sessionFlag.findMany refresh overwrites stale pre-lock before[].flags.
    vi.clearAllMocks();
    frozenFlagEvidenceMock.mockResolvedValue(false);
    const staleSibling = { ...sibling, flags: [] };
    const h5 = makeHarness([primary, staleSibling]);
    (
      h5.tx as Record<string, unknown>
    ).sessionFlag = {
      findMany: vi.fn(async () => [
        {
          id: "flag-live-post-lock",
          sessionId: "sess-a-sibling",
          state: "PENDING",
          expected: -1,
          observed: -1,
        },
      ]),
    };
    await correctAttendance(h5.db, baseInput, { id: "admin-1" });
    const postLockPrimaryUpdate = h5.tx.session.update.mock.calls.find(
      (call) =>
        ((call as unknown[])[0] as { where: { id: string } }).where.id ===
        "sess-b-primary",
    );
    expect(
      (
        (postLockPrimaryUpdate as unknown[] | undefined)?.[0] as
          | { data: { shFactor: number; shCount: number } }
          | undefined
      )?.data,
    ).toMatchObject({ shFactor: 0, shCount: 0 });
  });
});

describe("correctAttendance room existence and future-date guards", () => {
  it("rejects a nonexistent actualRoomId with BAD_REQUEST before updating the session", async () => {
    const session = makeSessionFixture({ actualRoomId: "room-1" });
    const { db, tx } = makeHarness([session]);
    tx.$queryRaw.mockImplementation((async (
      parts: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const sql = parts.join("?");
      if (sql.includes('FROM "Room"')) return [];
      const first = typeof values[0] === "string" ? values[0] : "admin-1";
      return [{ id: first }];
    }) as () => Promise<Array<{ id: string }>>);

    await expect(
      correctAttendance(
        db,
        {
          id: "sess-1",
          expectedUpdatedAt,
          reason: "Move to deleted room",
          date: baseDate,
          startMin: 900,
          endMin: 960,
          tutorStatus: "PRESENT",
          tutorAbsentReason: null,
          comments: null,
          online: false,
          actualRoomId: "room-missing",
          ratingPreparedness: 5,
          ratingParticipation: 5,
          ratingUnderstanding: 5,
          ratingBehavior: 5,
          ratingProgress: 5,
          tutees: [
            {
              tuteeId: "tutee-1",
              status: "PRESENT",
              absenceReason: null,
            },
          ],
        },
        { id: "admin-1", name: "Admin User" },
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "A selected room no longer exists. Refresh the room list and select the room used.",
    });

    expect(tx.session.update).not.toHaveBeenCalled();
    expect(withAutomaticRecoveryCheckpointMock).not.toHaveBeenCalled();
  });

  it("skips room existence check when online is true", async () => {
    const session = makeSessionFixture({ actualRoomId: "room-1" });
    const { db, tx } = makeHarness([session]);
    tx.$queryRaw.mockImplementation((async (
      parts: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const sql = parts.join("?");
      if (sql.includes('FROM "Room"')) return [];
      const first = typeof values[0] === "string" ? values[0] : "admin-1";
      return [{ id: first }];
    }) as () => Promise<Array<{ id: string }>>);

    await expect(
      correctAttendance(
        db,
        {
          id: "sess-1",
          expectedUpdatedAt,
          reason: "Session moved online",
          date: baseDate,
          startMin: 900,
          endMin: 960,
          tutorStatus: "PRESENT",
          tutorAbsentReason: null,
          comments: null,
          online: true,
          actualRoomId: "room-missing",
          ratingPreparedness: 5,
          ratingParticipation: 5,
          ratingUnderstanding: 5,
          ratingBehavior: 5,
          ratingProgress: 5,
          tutees: [
            {
              tuteeId: "tutee-1",
              status: "PRESENT",
              absenceReason: null,
            },
          ],
        },
        { id: "admin-1", name: "Admin User" },
      ),
    ).resolves.toEqual({ ok: true });

    expect(tx.session.update).toHaveBeenCalledTimes(1);
  });

  it("rejects a future session date relative to the program timezone with BAD_REQUEST", async () => {
    const session = makeSessionFixture();
    const { db, tx } = makeHarness([session]);
    (tx as Record<string, unknown>).programSettings = {
      findUnique: vi.fn(async () => ({
        id: "program",
        timeZone: "Asia/Shanghai",
      })),
    };
    const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await expect(
      correctAttendance(
        db,
        {
          id: "sess-1",
          expectedUpdatedAt,
          reason: "Accidental future date",
          date: futureDate,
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
          tutees: [
            {
              tuteeId: "tutee-1",
              status: "PRESENT",
              absenceReason: null,
            },
          ],
        },
        { id: "admin-1", name: "Admin User" },
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Session date cannot be in the future.",
    });

    expect(tx.session.update).not.toHaveBeenCalled();
    expect(withAutomaticRecoveryCheckpointMock).not.toHaveBeenCalled();
  });
});
