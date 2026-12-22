import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import type { Session } from "next-auth";
import type { db as database } from "../db";
import type * as ApplicationStatusMod from "~/server/tutors/application-status";
import type * as InterviewHoursMod from "~/server/interview-hours";
import type * as RecoveryCaptureMod from "~/server/recovery/capture";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/tutors/application-status", async (importOriginal) => {
  const original = await importOriginal<typeof ApplicationStatusMod>();
  return {
    ...original,
    reconcileApplication: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock("~/server/interview-hours", async (importOriginal) => {
  const original = await importOriginal<typeof InterviewHoursMod>();
  return {
    ...original,
    recordInterviewApprovalService: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock("~/server/recovery/capture", async (importOriginal) => {
  const original = await importOriginal<typeof RecoveryCaptureMod>();
  return {
    ...original,
    beginAdmissionRecoveryCapture: vi.fn().mockResolvedValue(null),
    finishAdmissionRecoveryCapture: vi.fn().mockResolvedValue(undefined),
  };
});

import { createCaller } from "./root";
import {
  INTERVIEW_ID_MAX_LENGTH,
  MAX_INTERVIEW_PANEL_SIZE,
  interviewCompletionInput,
  interviewServiceInput,
} from "~/server/interview-hours";

const CUID = "c000000000000000000004001";
const UUID = "11111111-1111-4111-8111-111111111111";

function sessionFor(role: Session["role"], tutorId: string | null = null): Session {
  return {
    user: { id: CUID, name: "Bounds Tester", email: "bounds@example.test" },
    role,
    tutorId,
    historyAccessRevision: 1,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

function liveUserFor(role: Session["role"], tutorId: string | null = null) {
  return {
    id: CUID,
    role,
    name: "Bounds Tester",
    username: "boundstester",
    email: "bounds@example.test",
    tutorId,
    studentId: null,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    historyAccessRevision: 1,
    schoolDeparture: null,
    crewStatus: role === "CREW" ? "ACTIVE" : null,
    canTranslate: true,
    tutorAccessRevoked: false,
  };
}

function stubCaller(role: Session["role"] = "HEAD", tutorId: string | null = null) {
  const known: Record<string, unknown> = {
    user: { findUnique: vi.fn().mockResolvedValue(liveUserFor(role, tutorId)) },
    tutor: {
      findUnique: vi
        .fn()
        .mockResolvedValue(tutorId ? { id: tutorId, status: "ACTIVE" } : null),
    },
    programFeature: { findMany: vi.fn().mockResolvedValue([]) },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRaw: vi.fn().mockResolvedValue(0),
  };
  const dbProxy: Record<string, unknown> = new Proxy(known, {
    get(target, prop) {
      if (prop === "$transaction") {
        return async <T>(fn: (tx: unknown) => Promise<T>) => fn(dbProxy);
      }
      if (prop in target) return target[prop as string];
      return {
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
        create: vi.fn().mockResolvedValue({ id: "stub" }),
      };
    },
  });
  return createCaller({
    db: dbProxy as unknown as typeof database,
    headers: new Headers(),
    session: sessionFor(role, tutorId),
  });
}

const makeCuids = (n: number) =>
  Array.from({ length: n }, (_, i) => `c${String(i).padStart(24, "0")}`);

describe("Round-2 #1131: Bounded page offsets across tRPC routers", () => {
  it("rejects page > 10_000 and negative page with BAD_REQUEST on approval.list, translationReview.list, and interviewManagement.options", async () => {
    const head = stubCaller("HEAD");
    for (const badPage of [-1, 10_001, 100_000_000, 2_147_483_647]) {
      await expect(
        head.approval.list({ page: badPage }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        head.translationReview.list({ page: badPage }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        head.interviewManagement.options({ page: badPage }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });
});

describe("Round-2 #1131: Bounded array inputs across non-admin and admin tRPC routers", () => {
  it("rejects oversized arrays on tutor, crew, corrections, home, i18n, and localization routers with BAD_REQUEST", async () => {
    const tutor = stubCaller("TUTOR", CUID);
    const crew = stubCaller("CREW");
    const head = stubCaller("HEAD");

    await expect(
      tutor.tutor.checkAttendanceWarnings({
        pairingId: CUID,
        date: new Date(),
        tuteeIds: makeCuids(101),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      tutor.tutor.checkAttendanceWarnings({
        pairingId: CUID,
        date: new Date(),
        tuteeIds: [CUID],
        mergePairingIds: makeCuids(6),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      tutor.tutor.submitAttendance({
        pairingId: CUID,
        date: new Date(),
        tutorStatus: "PRESENT",
        tutees: makeCuids(101).map((tuteeId) => ({
          tuteeId,
          status: "PRESENT" as const,
        })),
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        comments: "Oversized tutees payload",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      tutor.tutor.submitAttendance({
        pairingId: CUID,
        date: new Date(),
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: CUID, status: "PRESENT" as const }],
        mergePairingIds: makeCuids(6),
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        comments: "Oversized mergePairingIds payload",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      tutor.tutor.submitAttendance({
        pairingId: CUID,
        date: new Date(),
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: CUID, status: "PRESENT" as const }],
        cards: Array.from({ length: 21 }, () => ({
          tuteeId: CUID,
          color: "RED" as const,
          reason: "Late",
        })),
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        comments: "Oversized cards payload",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      tutor.tutor.setAvailability({ slotIds: makeCuids(201) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      crew.crew.submitPatrol({
        submissionKey: UUID,
        observations: makeCuids(201).map((roomId) => ({
          roomId,
          headcount: "ONE" as const,
        })),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.corrections.correctPatrol({
        id: CUID,
        expectedUpdatedAt: new Date(),
        reason: "Oversized patrol correction test",
        note: null,
        observations: makeCuids(201).map((id) => ({
          id,
          headcount: "ONE" as const,
          observedAt: new Date(),
          roomId: CUID,
        })),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.home.reorderSections({ ids: makeCuids(201) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.home.reorderPages({ ids: makeCuids(201) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.i18n.reorderLanguages({
        codes: Array.from({ length: 51 }, (_, i) => `l${i}`),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.localization.strings({
        locale: "zh",
        refLocales: Array.from({ length: 21 }, (_, i) => `l${i}`),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("rejects oversized arrays on all 8 admin router mutations with BAD_REQUEST", async () => {
    const head = stubCaller("HEAD");

    await expect(
      head.admin.reorderCatalogue({ kind: "levels", ids: makeCuids(501) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.admin.createPairing({
        tutorId: CUID,
        timeSlotId: CUID,
        subject: "Math",
        tuteeIds: makeCuids(101),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.admin.updatePairing({
        id: CUID,
        tutorId: CUID,
        timeSlotId: CUID,
        subject: "Math",
        tuteeIds: makeCuids(101),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.admin.updateTutee({
        id: CUID,
        expectedUpdatedAt: new Date(),
        englishName: "Student",
        status: "ACTIVE",
        slotIds: makeCuids(201),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.admin.assignSignup({
        tuteeId: CUID,
        expectedUpdatedAt: new Date(),
        assignments: makeCuids(51).map((tutorId) => ({
          subject: "Math",
          tutorId,
        })),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.admin.batchUpdateSubjects({ ids: makeCuids(501), active: true }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.admin.recordMeetingAttendance({
        meetingId: CUID,
        entries: makeCuids(501).map((tutorId) => ({
          tutorId,
          status: "PRESENT" as const,
        })),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      head.admin.setPatrolOrder({ roomIds: makeCuids(501) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("Round-2 #1130: tutor.ts recoveryVoidedAt guards", () => {
  it("tutor.setAvailability rejects a recovery-voided account", async () => {
    const dbBase: Record<string, unknown> = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(0),
      programFeature: { findMany: vi.fn().mockResolvedValue([]) },
      user: {
        findUnique: vi.fn().mockResolvedValue(liveUserFor("TUTOR", CUID)),
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: CUID,
          tutorId: CUID,
          role: "TUTOR",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: new Date(),
          tutorAccessRevoked: false,
        }),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({ id: CUID, status: "ACTIVE" }),
      },
      auditLog: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
    };
    const dbMock: Record<string, unknown> = new Proxy(dbBase, {
      get(target, prop) {
        if (prop === "$transaction") {
          return async <T>(fn: (tx: unknown) => Promise<T>) => fn(dbMock);
        }
        if (prop in target) return target[prop as string];
        return {
          findUnique: vi.fn().mockResolvedValue(null),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: "stub",
            snapshots: [],
            entities: [],
          }),
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
          create: vi.fn().mockResolvedValue({ id: "stub" }),
        };
      },
    });
    const caller = createCaller({
      db: dbMock as unknown as typeof database,
      headers: new Headers(),
      session: sessionFor("TUTOR", CUID),
    });
    await expect(
      caller.tutor.setAvailability({ slotIds: [CUID] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("tutor.decideInterview rejects a recovery-voided currentChair with FORBIDDEN", async () => {
    const APP_ID = "c000000000000000000004099";
    let inTx = false;
    const dbBase: Record<string, unknown> = {
      $queryRaw: vi.fn().mockImplementation(async () => {
        inTx = true;
        return [];
      }),
      $executeRaw: vi.fn().mockResolvedValue(0),
      programFeature: { findMany: vi.fn().mockResolvedValue([]) },
      user: {
        findUnique: vi.fn().mockImplementation(async () => {
          if (!inTx) return liveUserFor("HEAD", CUID);
          return {
            ...liveUserFor("HEAD", CUID),
            recoveryVoidedAt: new Date("2026-09-01T00:00:00.000Z"),
          };
        }),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({ id: CUID, status: "ACTIVE" }),
        count: vi.fn().mockResolvedValue(1),
      },
      tutorApplication: {
        findUnique: vi.fn().mockResolvedValue({
          id: APP_ID,
          type: "INITIAL",
          status: "INTERVIEW",
          isInvalid: false,
          updatedAt: new Date("2026-09-01T00:00:00.000Z"),
          interviewers: [{ tutorId: CUID, isHead: true }],
        }),
      },
    };
    const dbMock: Record<string, unknown> = new Proxy(dbBase, {
      get(target, prop) {
        if (prop === "$transaction") {
          return async <T>(fn: (tx: unknown) => Promise<T>) => fn(dbMock);
        }
        if (prop in target) return target[prop as string];
        return {
          findUnique: vi.fn().mockResolvedValue(null),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: "stub",
            snapshots: [],
            entities: [],
          }),
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
          count: vi.fn().mockResolvedValue(0),
          create: vi.fn().mockResolvedValue({ id: "stub" }),
        };
      },
    });
    const caller = createCaller({
      db: dbMock as unknown as typeof database,
      headers: new Headers(),
      session: sessionFor("HEAD", CUID),
    });
    await expect(
      caller.tutor.decideInterview({
        applicationId: APP_ID,
        accept: false,
        comment: "Declined",
        expectedUpdatedAt: new Date("2026-09-01T00:00:00.000Z"),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("tutor.decideInterview post-reconciliation linked-user check filters recoveryVoidedAt: null and throws CONFLICT when no live linked user or usable code exists", async () => {
    const APP_ID = "c000000000000000000004098";
    const PROMOTED_TUTOR_ID = "c000000000000000000004097";
    const PANEL_2 = "c000000000000000000004002";
    const PANEL_3 = "c000000000000000000004003";
    const UPDATED_AT = new Date("2026-09-01T00:00:00.000Z");
    const COMPLETED_AT = new Date("2026-09-01T09:00:00.000Z");
    const userCount = vi.fn().mockResolvedValue(0);
    const appRow = {
      id: APP_ID,
      name: "Applicant",
      email: "applicant@example.test",
      type: "INITIAL",
      status: "INTERVIEW",
      isInvalid: false,
      updatedAt: UPDATED_AT,
      promotedTutorId: PROMOTED_TUTOR_ID,
      interviewCompletedAt: null,
      interviewDurationMin: null,
      decidedByTutorId: null,
      decisionComment: null,
      subjects: ["Math"],
      level: "Standard",
      grade: "10",
      studentId: null,
      interviewers: [
        { tutorId: CUID, isHead: true },
        { tutorId: PANEL_2, isHead: false },
        { tutorId: PANEL_3, isHead: false },
      ],
    };
    const dbBase: Record<string, unknown> = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(0),
      programFeature: { findMany: vi.fn().mockResolvedValue([]) },
      user: {
        findUnique: vi.fn().mockResolvedValue(liveUserFor("HEAD", CUID)),
        findUniqueOrThrow: vi.fn().mockResolvedValue(liveUserFor("HEAD", CUID)),
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        count: userCount,
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({
          id: CUID,
          status: "ACTIVE",
          name: "Chair",
          subjects: [],
        }),
        findUniqueOrThrow: vi.fn().mockImplementation(
          async (args?: { where?: { id?: string } }) => ({
            id: args?.where?.id ?? PROMOTED_TUTOR_ID,
            personId: null,
            historyIdentityRevision: 0,
            user: null,
            status: "ACTIVE",
            name: "Chair",
            subjects: [],
          }),
        ),
        findMany: vi.fn().mockResolvedValue([
          {
            id: CUID,
            name: "Chair",
            status: "ACTIVE",
            user: {
              role: "HEAD",
              suspendedAt: null,
              tutorAccessRevoked: false,
              mergedIntoId: null,
              recoveryVoidedAt: null,
            },
          },
          {
            id: PANEL_2,
            name: "Panel 2",
            status: "ACTIVE",
            user: {
              role: "TUTOR",
              suspendedAt: null,
              tutorAccessRevoked: false,
              mergedIntoId: null,
              recoveryVoidedAt: null,
            },
          },
          {
            id: PANEL_3,
            name: "Panel 3",
            status: "ACTIVE",
            user: {
              role: "TUTOR",
              suspendedAt: null,
              tutorAccessRevoked: false,
              mergedIntoId: null,
              recoveryVoidedAt: null,
            },
          },
        ]),
        count: vi.fn().mockResolvedValue(1),
        update: vi.fn().mockResolvedValue({ id: PROMOTED_TUTOR_ID }),
      },
      tutorApplication: {
        findUnique: vi.fn().mockResolvedValue(appRow),
        findUniqueOrThrow: vi.fn().mockResolvedValue(appRow),
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
        update: vi.fn().mockResolvedValue({ ...appRow, status: "ACCEPTED" }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      applicationSubjectIntent: {
        findMany: vi.fn().mockResolvedValue([{ subjectId: "sub-math" }]),
      },
      qualificationGrant: {
        count: vi.fn().mockResolvedValue(1),
        findMany: vi.fn().mockResolvedValue([]),
      },
      interviewAssignment: {
        findUnique: vi.fn().mockResolvedValue({ isHead: true }),
        findMany: vi.fn().mockResolvedValue([
          { tutorId: CUID, isHead: true },
          { tutorId: PANEL_2, isHead: false },
          { tutorId: PANEL_3, isHead: false },
        ]),
      },
      interviewVote: {
        findMany: vi.fn().mockResolvedValue([
          { tutorId: CUID, accept: true },
          { tutorId: PANEL_2, accept: true },
          { tutorId: PANEL_3, accept: true },
        ]),
      },
      serviceHourAdjustment: {
        findMany: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockResolvedValue({ id: "adj-1" }),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      registrationCode: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue(null),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      programSetting: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      policyDocument: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "doc-tutor",
            slug: "tutor-policy",
            locale: "en",
            title: "Tutor Policy",
            body: "Tutor policy content",
            version: "1",
            updatedAt: UPDATED_AT,
          },
        ]),
      },
      policyAcceptance: {
        findFirst: vi.fn().mockResolvedValue({ id: "acc-1" }),
      },
      admissionRecoveryAction: {
        create: vi.fn().mockResolvedValue({ id: "rec-1" }),
        update: vi.fn().mockResolvedValue({ id: "rec-1" }),
      },
      auditLog: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
    };
    const dbMock: Record<string, unknown> = new Proxy(dbBase, {
      get(target, prop) {
        if (prop === "$transaction") {
          return async <T>(fn: (tx: unknown) => Promise<T>) => fn(dbMock);
        }
        if (prop in target) return target[prop as string];
        return {
          findUnique: vi.fn().mockResolvedValue(null),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: "stub",
            snapshots: [],
            entities: [],
          }),
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
          count: vi.fn().mockResolvedValue(0),
          create: vi.fn().mockResolvedValue({ id: "stub" }),
          createMany: vi.fn().mockResolvedValue({ count: 0 }),
          update: vi.fn().mockResolvedValue({ id: "stub" }),
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        };
      },
    });
    const caller = createCaller({
      db: dbMock as unknown as typeof database,
      headers: new Headers(),
      session: sessionFor("HEAD", CUID),
    });
    await expect(
      caller.tutor.decideInterview({
        applicationId: APP_ID,
        accept: true,
        comment: "Approved",
        expectedUpdatedAt: UPDATED_AT,
        completion: {
          durationMin: 30,
          completedAt: COMPLETED_AT,
          attendedTutorIds: [CUID, PANEL_2, PANEL_3],
        },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(userCount).toHaveBeenCalledTimes(1);
    const countArg = userCount.mock.calls[0]?.[0] as
      | { where?: Record<string, unknown> }
      | undefined;
    expect(countArg?.where).toMatchObject({
      tutorId: PROMOTED_TUTOR_ID,
      email: "applicant@example.test",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    });
  });
});

describe("Round-4 #1315: Bounded interview, split, and tutee inputs", () => {
  function spyCaller(role: Session["role"] = "HEAD", tutorId: string | null = null) {
    const modelSpy = vi.fn();
    const known: Record<string, unknown> = {
      user: {
        findUnique: vi.fn().mockResolvedValue(liveUserFor(role, tutorId)),
        findUniqueOrThrow: vi.fn().mockImplementation(async () => {
          modelSpy("user.findUniqueOrThrow");
          return liveUserFor(role, tutorId);
        }),
      },
      tutor: {
        findUnique: vi
          .fn()
          .mockResolvedValue(tutorId ? { id: tutorId, status: "ACTIVE" } : null),
      },
      programFeature: { findMany: vi.fn().mockResolvedValue([]) },
      auditLog: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(0),
    };
    const dbProxy: Record<string, unknown> = new Proxy(known, {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        const model = String(prop);
        return {
          findUnique: vi.fn().mockImplementation(async () => {
            modelSpy(`${model}.findUnique`);
            return null;
          }),
          findUniqueOrThrow: vi.fn().mockImplementation(async () => {
            modelSpy(`${model}.findUniqueOrThrow`);
            throw new Error(`stub ${model}.findUniqueOrThrow`);
          }),
          findFirst: vi.fn().mockImplementation(async () => {
            modelSpy(`${model}.findFirst`);
            return null;
          }),
          findMany: vi.fn().mockImplementation(async () => {
            modelSpy(`${model}.findMany`);
            return [];
          }),
          count: vi.fn().mockImplementation(async () => {
            modelSpy(`${model}.count`);
            return 0;
          }),
          create: vi.fn().mockImplementation(async () => {
            modelSpy(`${model}.create`);
            return { id: "stub" };
          }),
        };
      },
    });
    known.$transaction = async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn(dbProxy);
    return {
      caller: createCaller({
        db: dbProxy as unknown as typeof database,
        headers: new Headers(),
        session: sessionFor(role, tutorId),
      }),
      modelSpy,
    };
  }

  async function expectZodRejected(run: () => Promise<unknown>) {
    let caught: unknown;
    try {
      await run();
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "BAD_REQUEST" });
    expect((caught as { cause?: unknown }).cause).toBeInstanceOf(ZodError);
  }

  async function expectZodAccepted(
    run: () => Promise<unknown>,
    modelSpy: ReturnType<typeof vi.fn>,
  ) {
    modelSpy.mockClear();
    let caught: unknown;
    try {
      await run();
    } catch (error) {
      caught = error;
    }
    if (caught !== undefined) {
      expect((caught as { cause?: unknown }).cause).not.toBeInstanceOf(ZodError);
    }
    expect(modelSpy).toHaveBeenCalled();
  }

  const maxId = "t".repeat(INTERVIEW_ID_MAX_LENGTH);
  const overId = "t".repeat(INTERVIEW_ID_MAX_LENGTH + 1);
  const completedAt = new Date("2026-09-01T09:00:00.000Z");
  const expectedUpdatedAt = new Date("2026-09-01T00:00:00.000Z");

  it("bounds attendedTutorIds count and element length on interviewServiceInput, interviewCompletionInput, tutor.decideInterview, and interviewManagement.complete", async () => {
    expect(
      interviewServiceInput.safeParse({
        durationMin: 30,
        completedAt,
        attendedTutorIds: makeCuids(MAX_INTERVIEW_PANEL_SIZE),
      }).success,
    ).toBe(true);
    expect(
      interviewServiceInput.safeParse({
        durationMin: 30,
        completedAt,
        attendedTutorIds: [maxId],
      }).success,
    ).toBe(true);
    expect(
      interviewServiceInput.safeParse({
        durationMin: 30,
        completedAt,
        attendedTutorIds: [],
      }).success,
    ).toBe(false);
    expect(
      interviewServiceInput.safeParse({
        durationMin: 30,
        completedAt,
        attendedTutorIds: makeCuids(MAX_INTERVIEW_PANEL_SIZE + 1),
      }).success,
    ).toBe(false);
    expect(
      interviewServiceInput.safeParse({
        durationMin: 30,
        completedAt,
        attendedTutorIds: [""],
      }).success,
    ).toBe(false);
    expect(
      interviewServiceInput.safeParse({
        durationMin: 30,
        completedAt,
        attendedTutorIds: [overId],
      }).success,
    ).toBe(false);
    expect(
      interviewCompletionInput.safeParse({
        applicationId: maxId,
        reason: "Valid completion",
        durationMin: 30,
        completedAt,
        attendedTutorIds: [CUID],
      }).success,
    ).toBe(true);
    expect(
      interviewCompletionInput.safeParse({
        applicationId: overId,
        reason: "Oversized applicationId",
        durationMin: 30,
        completedAt,
        attendedTutorIds: [CUID],
      }).success,
    ).toBe(false);

    const head = spyCaller("HEAD", CUID);
    for (const badIds of [makeCuids(MAX_INTERVIEW_PANEL_SIZE + 1), [""], [overId]]) {
      await expectZodRejected(() =>
        head.caller.interviewManagement.complete({
          applicationId: CUID,
          reason: "Bounds check",
          durationMin: 30,
          completedAt,
          attendedTutorIds: badIds,
        }),
      );
      await expectZodRejected(() =>
        head.caller.tutor.decideInterview({
          applicationId: CUID,
          accept: true,
          comment: "Approved",
          expectedUpdatedAt,
          completion: { durationMin: 30, completedAt, attendedTutorIds: badIds },
        }),
      );
    }

    // Valid boundary value passes Zod validation and reaches the procedure body.
    await expectZodAccepted(
      () =>
        head.caller.interviewManagement.complete({
          applicationId: maxId,
          reason: "Valid boundary",
          durationMin: 30,
          completedAt,
          attendedTutorIds: Array.from(
            { length: MAX_INTERVIEW_PANEL_SIZE },
            (_, i) => `${i}${"x".repeat(INTERVIEW_ID_MAX_LENGTH - 1)}`,
          ),
        }),
      head.modelSpy,
    );
  });

  it("bounds attendedTutorIds on qualificationApplication.decide while preserving empty retained-service semantics", async () => {
    const head = spyCaller("HEAD", CUID);

    for (const badIds of [makeCuids(MAX_INTERVIEW_PANEL_SIZE + 1), [""], [overId]]) {
      await expectZodRejected(() =>
        head.caller.qualificationApplication.decide({
          id: CUID,
          accept: true,
          comment: "Bounds check",
          expectedUpdatedAt,
          completion: { durationMin: 30, completedAt, attendedTutorIds: badIds },
        }),
      );
    }
    await expectZodRejected(() =>
      head.caller.qualificationApplication.decide({
        id: overId,
        accept: true,
        comment: "Oversized id",
        expectedUpdatedAt,
      }),
    );
    await expectZodRejected(() =>
      head.caller.qualificationApplication.decide({
        id: CUID,
        accept: true,
        comment: "Empty without retain flag",
        expectedUpdatedAt,
        completion: { durationMin: 30, completedAt, attendedTutorIds: [] },
      }),
    );

    // Retained-service empty array passes Zod validation and reaches the procedure body.
    await expectZodAccepted(
      () =>
        head.caller.qualificationApplication.decide({
          id: maxId,
          accept: true,
          comment: "Retained empty intersection",
          expectedUpdatedAt,
          retainRecordedService: true,
          completion: { durationMin: 30, completedAt, attendedTutorIds: [] },
        }),
      head.modelSpy,
    );

    // Exact 8-member panel with max-length IDs passes Zod validation.
    await expectZodAccepted(
      () =>
        head.caller.qualificationApplication.decide({
          id: maxId,
          accept: true,
          comment: "Max panel size",
          expectedUpdatedAt,
          completion: {
            durationMin: 30,
            completedAt,
            attendedTutorIds: Array.from(
              { length: MAX_INTERVIEW_PANEL_SIZE },
              (_, i) => `${i}${"y".repeat(INTERVIEW_ID_MAX_LENGTH - 1)}`,
            ),
          },
        }),
      head.modelSpy,
    );
  });

  it("bounds childOffers key length and entry count on sessionPlanning.formalizeSplit", async () => {
    const tutor = spyCaller("TUTOR", CUID);
    const validSlot = { date: "2026-09-14", startMin: 900, online: true };
    const makeOffers = (count: number, keyLength = 25) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          `k${String(i).padStart(keyLength - 1, "0")}`,
          validSlot,
        ]),
      );

    await expectZodRejected(() =>
      tutor.caller.sessionPlanning.formalizeSplit({
        requestId: CUID,
        expectedVersion: 1,
        clientKey: UUID,
        childOffers: makeOffers(101),
      }),
    );

    await expectZodRejected(() =>
      tutor.caller.sessionPlanning.formalizeSplit({
        requestId: CUID,
        expectedVersion: 1,
        clientKey: UUID,
        childOffers: { "": validSlot },
      }),
    );

    await expectZodRejected(() =>
      tutor.caller.sessionPlanning.formalizeSplit({
        requestId: CUID,
        expectedVersion: 1,
        clientKey: UUID,
        childOffers: { ["k".repeat(129)]: validSlot },
      }),
    );

    await expectZodRejected(() =>
      tutor.caller.sessionPlanning.formalizeSplit({
        requestId: "r".repeat(129),
        expectedVersion: 1,
        clientKey: UUID,
      }),
    );

    // Exact boundary: 100 entries with 128-char keys passes Zod validation and reaches the procedure body.
    await expectZodAccepted(
      () =>
        tutor.caller.sessionPlanning.formalizeSplit({
          requestId: "r".repeat(128),
          expectedVersion: 1,
          clientKey: UUID,
          childOffers: makeOffers(100, 128),
        }),
      tutor.modelSpy,
    );
  });

  it("bounds englishName, email, phone, gradeLevel, and notes on admin.createTutee and admin.updateTutee (including whitespace-padded payloads)", async () => {
    const head = spyCaller("HEAD");
    const overLimits = [
      { englishName: "A".repeat(201) },
      { englishName: `${" ".repeat(65)}${"A".repeat(200)}` },
      { email: `${"a".repeat(245)}@example.test` },
      { phone: "1".repeat(41) },
      { phone: `${" ".repeat(105)}555` },
      { gradeLevel: "9".repeat(41) },
      { gradeLevel: `${" ".repeat(105)}10` },
      { notes: "N".repeat(2001) },
      { notes: `${" ".repeat(2065)}note` },
    ];

    for (const override of overLimits) {
      await expectZodRejected(() =>
        head.caller.admin.createTutee({
          englishName: "Student",
          ...override,
        }),
      );

      await expectZodRejected(() =>
        head.caller.admin.updateTutee({
          id: CUID,
          expectedUpdatedAt,
          englishName: "Student",
          status: "ACTIVE",
          ...override,
        }),
      );
    }

    // Exact boundary lengths (with modest surrounding whitespace) pass Zod validation and reach the procedure bodies.
    const validBoundary = {
      englishName: `  ${"A".repeat(200)}  `,
      email: `${"a".repeat(241)}@example.test`,
      phone: ` ${"1".repeat(40)} `,
      gradeLevel: ` ${"9".repeat(40)} `,
      notes: ` ${"N".repeat(2000)} `,
    };
    await expectZodAccepted(
      () => head.caller.admin.createTutee(validBoundary),
      head.modelSpy,
    );
    await expectZodAccepted(
      () =>
        head.caller.admin.updateTutee({
          id: CUID,
          expectedUpdatedAt,
          status: "ACTIVE",
          ...validBoundary,
        }),
      head.modelSpy,
    );
  });
});
