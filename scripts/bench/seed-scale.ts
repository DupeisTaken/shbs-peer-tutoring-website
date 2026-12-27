import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma";
import { hashPassword } from "../../src/server/auth/password";
import { assertIsolatedTestDatabase } from "../../src/server/database-test-safety";
import { utcDatabaseUrl } from "../../src/server/database-url";
import { monthKey } from "../../src/lib/service-hours";

export const BENCH_PASSWORD = "Password123!";

function benchId(label: string): string {
  return `cb${createHash("sha256").update(`shbs-bench:${label}`).digest("hex").slice(0, 23)}`;
}

export interface BenchUserCredential {
  id: string;
  email: string;
  username: string;
  password: string;
}

export interface ScaleSeedSummary {
  durationMs: number;
  benchUsers: BenchUserCredential[];
  totalUsers: number;
  totalTutors: number;
  totalTutees: number;
  totalPairings: number;
  totalSessions: number;
  totalNotifications: number;
  totalDirectMessages: number;
}

/**
 * Layer realistic school-scale data (tutors, tutees, pairings, sessions,
 * notifications, and 100+ eligible SSE bench users) on top of `prisma/seed.ts`.
 * Strictly refuses any URL outside loopback `*_test`.
 */
export async function seedBenchmarkScaleData(options: {
  databaseUrl: string;
  sseUserCount: number;
  extraTutors?: number;
  extraTutees?: number;
  extraPairings?: number;
  sessionsPerPairing?: number;
}): Promise<ScaleSeedSummary> {
  assertIsolatedTestDatabase(options.databaseUrl);
  const startedAt = performance.now();

  const db = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: utcDatabaseUrl(options.databaseUrl),
    }),
  });

  try {
    const activeTerm = await db.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
    });
    if (!activeTerm) {
      throw new Error(
        "Active term not found; run prisma/seed.ts before seedBenchmarkScaleData.",
      );
    }

    const [subjects, timeSlots, rooms] = await Promise.all([
      db.subject.findMany({
        where: { active: true },
        orderBy: { name: "asc" },
      }),
      db.timeSlot.findMany({
        where: { active: true },
        orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
      }),
      db.room.findMany({ orderBy: { name: "asc" } }),
    ]);

    if (subjects.length === 0 || timeSlots.length === 0) {
      throw new Error(
        "Base seed must provide at least one subject and time slot.",
      );
    }

    // Compute one real scrypt hash and reuse it across synthetic bench users.
    const passwordHash = hashPassword(BENCH_PASSWORD);
    const verifiedAt = new Date(Date.now() - 10 * 86_400_000);

    // 1. Seed eligible SSE bench accounts (each user holds 1 stream <= SSE_MAX_STREAMS_PER_USER=3).
    const sseUserCount = Math.max(100, options.sseUserCount);
    const benchUsers: BenchUserCredential[] = [];
    const userRows = [];
    for (let i = 1; i <= sseUserCount; i++) {
      const padded = String(i).padStart(3, "0");
      const id = benchId(`sse-user-${padded}`);
      const email = `bench-sse-${padded}@example.test`;
      const username = `benchsse${padded}`;
      benchUsers.push({ id, email, username, password: BENCH_PASSWORD });
      userRows.push({
        id,
        email,
        username,
        name: `Bench Student ${padded}`,
        firstName: "Bench",
        lastName: `Student${padded}`,
        passwordHash,
        role: "STUDENT" as const,
        tuteeMember: true,
        emailVerifiedAt: verifiedAt,
        mustChangePassword: false,
      });
    }
    await db.user.createMany({ data: userRows, skipDuplicates: true });

    // 2. Add realistic school-scale tutors, tutees, pairings, sessions, and notifications.
    const extraTutors = options.extraTutors ?? 36;
    const extraTutees = options.extraTutees ?? 120;
    const extraPairings = options.extraPairings ?? 72;
    const sessionsPerPairing = options.sessionsPerPairing ?? 5;

    const tutorIds: string[] = [];
    const tutorRows = [];
    for (let i = 1; i <= extraTutors; i++) {
      const padded = String(i).padStart(3, "0");
      const id = benchId(`tutor-${padded}`);
      tutorIds.push(id);
      tutorRows.push({
        id,
        firstName: "BenchTutor",
        lastName: `Member${padded}`,
        englishName: `BenchTutor Member${padded}`,
        username: `benchtutor${padded}`,
        email: `bench-tutor-${padded}@example.test`,
        status: "ACTIVE" as const,
        gradeLevel: 10 + (i % 3),
        preferredAssignedBlocks: 2,
      });
    }
    await db.tutor.createMany({ data: tutorRows, skipDuplicates: true });

    const tuteeIds: string[] = [];
    const tuteeRows = [];
    for (let i = 1; i <= extraTutees; i++) {
      const padded = String(i).padStart(3, "0");
      const id = benchId(`tutee-${padded}`);
      tuteeIds.push(id);
      const firstChoice = subjects[i % subjects.length]!;
      const secondChoice = subjects[(i + 3) % subjects.length]!;
      tuteeRows.push({
        id,
        firstName: "BenchTutee",
        lastName: `Learner${padded}`,
        englishName: `BenchTutee Learner${padded}`,
        email: `bench-tutee-${padded}@example.test`,
        preferredContact: `bench-tutee-${padded}@example.test`,
        gradeLevel: `G${9 + (i % 4)}`,
        status:
          i <= extraTutees - 15 ? ("ACTIVE" as const) : ("PENDING" as const),
        firstChoiceId: firstChoice.id,
        secondChoiceId: secondChoice.id,
        signedRulebook: true,
        signatureName: `BenchTutee Learner${padded}`,
        signedAt: verifiedAt,
        intakeTermId: activeTerm.id,
        signupSubmittedAt: new Date(Date.now() - (i + 2) * 3_600_000),
      });
    }
    await db.tutee.createMany({ data: tuteeRows, skipDuplicates: true });

    // Tutor & tutee slot availabilities (batched).
    const tutorAvailRows = [];
    for (let i = 0; i < tutorIds.length; i++) {
      const tutorId = tutorIds[i]!;
      for (let s = 0; s < 3; s++) {
        const slot = timeSlots[(i + s) % timeSlots.length]!;
        tutorAvailRows.push({ tutorId, slotId: slot.id });
      }
    }
    await db.tutorAvailability.createMany({
      data: tutorAvailRows,
      skipDuplicates: true,
    });

    const tuteeAvailRows = [];
    for (let i = 0; i < tuteeIds.length; i++) {
      const tuteeId = tuteeIds[i]!;
      for (let s = 0; s < 2; s++) {
        const slot = timeSlots[(i + s) % timeSlots.length]!;
        tuteeAvailRows.push({ tuteeId, slotId: slot.id });
      }
    }
    await db.tuteeAvailability.createMany({
      data: tuteeAvailRows,
      skipDuplicates: true,
    });

    // Pairings + PairingTutee join rows + dated Session rows.
    // Provision dedicated benchmark rooms so (roomId, timeSlotId) stays strictly
    // conflict-free under PostgreSQL's room-allocation exclusion trigger.
    const benchRoomCount = Math.max(
      12,
      Math.ceil(extraPairings / timeSlots.length) + 2,
    );
    const benchRoomIds: string[] = [];
    const benchRoomRows = [];
    for (let r = 1; r <= benchRoomCount; r++) {
      const padded = String(r).padStart(2, "0");
      const id = benchId(`room-${padded}`);
      benchRoomIds.push(id);
      benchRoomRows.push({
        id,
        name: `BenchRoom-${padded}`,
        programOrder: 100 + r,
        patrolOrder: 100 + r,
      });
    }
    await db.room.createMany({ data: benchRoomRows, skipDuplicates: true });

    const pairingRows = [];
    const pairingTuteeRows = [];
    const sessionRows = [];
    for (let i = 0; i < extraPairings; i++) {
      const padded = String(i + 1).padStart(3, "0");
      const pairingId = benchId(`pairing-${padded}`);
      const tutorId = tutorIds[i % tutorIds.length]!;
      const activeTuteePool = Math.max(1, extraTutees - 15);
      const tuteeId = tuteeIds[i % activeTuteePool]!;
      const subject = subjects[i % subjects.length]!;
      const slot = timeSlots[i % timeSlots.length]!;
      const roomId =
        benchRoomIds[Math.floor(i / timeSlots.length) % benchRoomIds.length] ??
        rooms[0]?.id ??
        null;
      pairingRows.push({
        id: pairingId,
        subject: subject.name,
        dayOfWeek: slot.dayOfWeek,
        startMin: slot.startMin,
        endMin: slot.endMin,
        tutorId,
        termId: activeTerm.id,
        roomId,
        roomMode: roomId ? ("FIXED" as const) : ("NONE" as const),
        timeSlotId: slot.id,
        scheduleConfirmed: true,
      });
      pairingTuteeRows.push({ pairingId, tuteeId });

      const durationMin = Math.max(30, slot.endMin - slot.startMin);
      for (let k = 0; k < sessionsPerPairing; k++) {
        const sessionDate = new Date(
          Date.now() - (k * 7 + (i % 5) + 1) * 86_400_000,
        );
        const sessionId = benchId(`session-${padded}-${k}`);
        sessionRows.push({
          id: sessionId,
          date: sessionDate,
          tutorStatus: "PRESENT" as const,
          startMin: slot.startMin,
          endMin: slot.endMin,
          ratingPreparedness: 5,
          ratingParticipation: 4,
          ratingUnderstanding: 4,
          ratingBehavior: 5,
          ratingProgress: 5,
          comments: `Scale benchmark session ${padded}-${k}`,
          month: monthKey(sessionDate),
          schoolYear: activeTerm.schoolYear,
          quarter: activeTerm.quarter,
          durationMin,
          shFactor: 1,
          shCount: Math.round((durationMin / 60) * 100) / 100,
          pairingId,
          timeSlotId: slot.id,
          tutorId,
          actualRoomId: roomId,
          online: roomId === null,
        });
      }
    }
    await db.pairing.createMany({ data: pairingRows, skipDuplicates: true });
    await db.pairingTutee.createMany({
      data: pairingTuteeRows,
      skipDuplicates: true,
    });
    await db.session.createMany({ data: sessionRows, skipDuplicates: true });

    // Seed notifications for admin accounts + bench users so inbox queries scan realistic rows.
    const staffUsers = await db.user.findMany({
      where: {
        OR: [
          { username: "admin" },
          { email: { in: ["manager@example.test", "chair@example.test"] } },
        ],
      },
      select: { id: true, email: true },
    });
    const notificationRows = [];
    const targetUserIds = [
      ...staffUsers.map((u) => u.id),
      ...benchUsers.slice(0, 30).map((u) => u.id),
    ];
    for (let uIdx = 0; uIdx < targetUserIds.length; uIdx++) {
      const userId = targetUserIds[uIdx]!;
      for (let n = 0; n < 10; n++) {
        notificationRows.push({
          id: benchId(`notif-${uIdx}-${n}`),
          userId,
          title: `Benchmark notice ${n + 1}`,
          category: n % 2 === 0 ? "program" : "scheduling",
          body: `Synthetic benchmark notification payload ${uIdx}-${n}.`,
          link: "/dashboard",
          inAppOnly: true,
          readAt: n < 7 ? verifiedAt : null,
          createdAt: new Date(Date.now() - n * 3_600_000),
        });
      }
    }
    await db.notification.createMany({
      data: notificationRows,
      skipDuplicates: true,
    });

    // Seed a dedicated conflict-free combined pairing group + AUTO pairings on
    // the first active slot so `allocateSlotCohort` benchmarks both combined-group
    // batch loading and multi-unit room allocation on real PostgreSQL 16.
    const cohortSlot = timeSlots[0]!;
    if (subjects.length >= 2) {
      const groupTutorId = benchId("cohort-group-tutor");
      const autoTutorId = benchId("cohort-auto-tutor");
      const groupTuteeA = benchId("cohort-group-tutee-a");
      const groupTuteeB = benchId("cohort-group-tutee-b");
      const autoTutee = benchId("cohort-auto-tutee");
      await db.tutor.createMany({
        data: [
          {
            id: groupTutorId,
            firstName: "BenchCohort",
            lastName: "GroupTutor",
            englishName: "BenchCohort GroupTutor",
            username: "benchcohortgrouptutor",
            email: "bench-cohort-group-tutor@example.test",
            status: "ACTIVE",
            gradeLevel: 11,
            preferredAssignedBlocks: 2,
          },
          {
            id: autoTutorId,
            firstName: "BenchCohort",
            lastName: "AutoTutor",
            englishName: "BenchCohort AutoTutor",
            username: "benchcohortautotutor",
            email: "bench-cohort-auto-tutor@example.test",
            status: "ACTIVE",
            gradeLevel: 11,
            preferredAssignedBlocks: 2,
          },
        ],
        skipDuplicates: true,
      });
      await db.tutee.createMany({
        data: [
          {
            id: groupTuteeA,
            firstName: "BenchCohort",
            lastName: "LearnerA",
            englishName: "BenchCohort LearnerA",
            email: "bench-cohort-tutee-a@example.test",
            preferredContact: "bench-cohort-tutee-a@example.test",
            gradeLevel: "G10",
            status: "ACTIVE",
            firstChoiceId: subjects[0]!.id,
            secondChoiceId: subjects[1]!.id,
            signedRulebook: true,
            signatureName: "BenchCohort LearnerA",
            signedAt: verifiedAt,
            intakeTermId: activeTerm.id,
            signupSubmittedAt: verifiedAt,
          },
          {
            id: groupTuteeB,
            firstName: "BenchCohort",
            lastName: "LearnerB",
            englishName: "BenchCohort LearnerB",
            email: "bench-cohort-tutee-b@example.test",
            preferredContact: "bench-cohort-tutee-b@example.test",
            gradeLevel: "G10",
            status: "ACTIVE",
            firstChoiceId: subjects[0]!.id,
            secondChoiceId: subjects[1]!.id,
            signedRulebook: true,
            signatureName: "BenchCohort LearnerB",
            signedAt: verifiedAt,
            intakeTermId: activeTerm.id,
            signupSubmittedAt: verifiedAt,
          },
          {
            id: autoTutee,
            firstName: "BenchCohort",
            lastName: "LearnerC",
            englishName: "BenchCohort LearnerC",
            email: "bench-cohort-tutee-c@example.test",
            preferredContact: "bench-cohort-tutee-c@example.test",
            gradeLevel: "G10",
            status: "ACTIVE",
            firstChoiceId: subjects[0]!.id,
            secondChoiceId: subjects[1]!.id,
            signedRulebook: true,
            signatureName: "BenchCohort LearnerC",
            signedAt: verifiedAt,
            intakeTermId: activeTerm.id,
            signupSubmittedAt: verifiedAt,
          },
        ],
        skipDuplicates: true,
      });

      const groupId = benchId("cohort-group-1");
      const groupPairingA = benchId("cohort-group-pairing-a");
      const groupPairingB = benchId("cohort-group-pairing-b");
      const autoPairing = benchId("cohort-auto-pairing-1");

      await db.pairingGroup.createMany({
        data: [
          {
            id: groupId,
            tutorId: groupTutorId,
            termId: activeTerm.id,
            primaryPairingId: groupPairingA,
          },
        ],
        skipDuplicates: true,
      });
      await db.pairing.createMany({
        data: [
          {
            id: groupPairingA,
            subject: subjects[0]!.name,
            dayOfWeek: cohortSlot.dayOfWeek,
            startMin: cohortSlot.startMin,
            endMin: cohortSlot.endMin,
            tutorId: groupTutorId,
            termId: activeTerm.id,
            roomId: null,
            roomMode: "AUTO",
            roomNeedsAssignment: false,
            roomShortageKey: null,
            timeSlotId: cohortSlot.id,
            scheduleConfirmed: true,
            groupId,
          },
          {
            id: groupPairingB,
            subject: subjects[1]!.name,
            dayOfWeek: cohortSlot.dayOfWeek,
            startMin: cohortSlot.startMin,
            endMin: cohortSlot.endMin,
            tutorId: groupTutorId,
            termId: activeTerm.id,
            roomId: null,
            roomMode: "AUTO",
            roomNeedsAssignment: false,
            roomShortageKey: null,
            timeSlotId: cohortSlot.id,
            scheduleConfirmed: true,
            groupId,
          },
          {
            id: autoPairing,
            subject: subjects[0]!.name,
            dayOfWeek: cohortSlot.dayOfWeek,
            startMin: cohortSlot.startMin,
            endMin: cohortSlot.endMin,
            tutorId: autoTutorId,
            termId: activeTerm.id,
            roomId: null,
            roomMode: "AUTO",
            roomNeedsAssignment: false,
            roomShortageKey: null,
            timeSlotId: cohortSlot.id,
            scheduleConfirmed: true,
          },
        ],
        skipDuplicates: true,
      });
      await db.pairingTutee.createMany({
        data: [
          { pairingId: groupPairingA, tuteeId: groupTuteeA },
          { pairingId: groupPairingA, tuteeId: groupTuteeB },
          { pairingId: groupPairingB, tuteeId: groupTuteeA },
          { pairingId: groupPairingB, tuteeId: groupTuteeB },
          { pairingId: autoPairing, tuteeId: autoTutee },
        ],
        skipDuplicates: true,
      });
    }

    // Seed realistic direct messages for `messaging.inboxPage` benchmarking across staff accounts.
    const tutorUser = await db.user.findFirst({
      where: { email: "alice@example.edu" },
      select: { id: true },
    });
    if (staffUsers.length > 0 && tutorUser) {
      const dmRows = [];
      for (const staff of staffUsers) {
        for (let m = 0; m < 24; m++) {
          const senderId = m % 2 === 0 ? staff.id : tutorUser.id;
          const recipientId = m % 2 === 0 ? tutorUser.id : staff.id;
          dmRows.push({
            id: benchId(`dm-${staff.id}-${m}`),
            senderId,
            recipientId,
            body: `Benchmark direct message ${m + 1} for inbox pagination validation.`,
            clientKey: benchId(`dm-key-${staff.id}-${m}`),
            createdAt: new Date(Date.now() - (m + 1) * 1_800_000),
            readAt: m >= 4 ? verifiedAt : null,
            supervisable: false,
          });
        }
      }
      await db.directMessage.createMany({
        data: dmRows,
        skipDuplicates: true,
      });
    }

    const [
      totalUsers,
      totalTutors,
      totalTutees,
      totalPairings,
      totalSessions,
      totalNotifications,
      totalDirectMessages,
    ] = await Promise.all([
      db.user.count(),
      db.tutor.count(),
      db.tutee.count(),
      db.pairing.count(),
      db.session.count(),
      db.notification.count(),
      db.directMessage.count(),
    ]);

    return {
      durationMs: Math.round(performance.now() - startedAt),
      benchUsers,
      totalUsers,
      totalTutors,
      totalTutees,
      totalPairings,
      totalSessions,
      totalNotifications,
      totalDirectMessages,
    };
  } finally {
    await db.$disconnect();
  }
}
