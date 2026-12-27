import type { Session } from "next-auth";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type * as EnvModule from "~/env";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

// Keep production audit middleware, email sender, and direct-delivery receipt
// settling real; only mock nodemailer so SMTP acceptance/rejection runs through
// the actual post-commit deferral path.
const smtp = vi.hoisted(() => ({
  send: vi.fn(),
  configured: true,
  production: true,
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail: smtp.send, close: vi.fn() }) },
}));
vi.mock("~/env", async (importOriginal) => {
  const original = await importOriginal<typeof EnvModule>();
  return {
    env: new Proxy(original.env, {
      get(target, key) {
        if (key === "NODE_ENV") {
          return smtp.production ? "production" : "development";
        }
        if (key === "SMTP_HOST") return "smtp.example.test";
        if (key === "SMTP_PORT") return 465;
        if (key === "EMAIL_SECURITY_FROM") {
          return smtp.configured ? "security@example.test" : undefined;
        }
        if (key === "SMTP_SECURITY_PASSWORD") {
          return smtp.configured ? "synthetic-password" : undefined;
        }
        if (
          [
            "SMTP_SECURITY_USER",
            "EMAIL_FROM",
            "SMTP_PASSWORD",
            "SMTP_USER",
          ].includes(String(key))
        ) {
          return undefined;
        }
        const value: unknown = Reflect.get(target, key);
        return value;
      },
    }),
  };
});

import { listAccountsDirectory } from "~/server/admin/accounts-directory";
import { transferHead } from "~/server/admin/governance";
import {
  createTutor,
  sendTutorSetup,
  updateTutor,
} from "~/server/admin/tutor-roster";
import { createCaller } from "~/server/api/root";
import { deliverRegistrationCodeEmail } from "~/server/auth/registration-codes";
import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { changeSchoolDeparture } from "~/server/school-departure";
import { inTransaction, type DomainDb } from "~/server/transactions";
import { assignApplicationInterviewers } from "~/server/tutors/application-admin";

const HEAD_PASSWORD = "Post1545HeadPassword!";
const HEAD_PASSWORD_HASH = hashPasswordForTest(HEAD_PASSWORD);
const VERIFIED_AT = new Date("2026-09-01T00:00:00.000Z");

const HEAD_ID = "c154500000000000000000001";
const ADMIN_ID = "c154500000000000000000002";
const DEMOTED_ID = "c154500000000000000000003";
const ACTIVE_TERM_ID = "c154500000000000000000010";
const INACTIVE_TERM_ID = "c154500000000000000000011";
const MISSING_ID = "c154599999999999999999999";

function callerFor(
  userId = HEAD_ID,
  role: Session["role"] = "HEAD",
  tutorId: string | null = null,
) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: {
        id: userId,
        name: "Synthetic Staff",
        email: `${userId}@example.test`,
      },
      role,
      tutorId,
      expires: "2099-01-01T00:00:00.000Z",
    },
  });
}

async function seedBaseFixtures() {
  await db.term.createMany({
    data: [
      {
        id: ACTIVE_TERM_ID,
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
      },
      {
        id: INACTIVE_TERM_ID,
        schoolYear: "25-26",
        quarter: "Q4",
        name: "25-26 Q4",
        active: false,
      },
    ],
  });
  await db.user.createMany({
    data: [
      {
        id: HEAD_ID,
        name: "Synthetic Head",
        username: "synhead",
        email: "head@example.test",
        role: "HEAD",
        passwordHash: HEAD_PASSWORD_HASH,
        emailVerifiedAt: VERIFIED_AT,
      },
      {
        id: ADMIN_ID,
        name: "Synthetic Admin",
        username: "synadmin",
        email: "admin@example.test",
        role: "ADMIN",
        passwordHash: HEAD_PASSWORD_HASH,
        emailVerifiedAt: VERIFIED_AT,
      },
      {
        id: DEMOTED_ID,
        name: "Demoted Staff",
        username: "demotedstaff",
        email: "demoted@example.test",
        role: "STUDENT",
        passwordHash: HEAD_PASSWORD_HASH,
        emailVerifiedAt: VERIFIED_AT,
      },
    ],
  });
}

async function seedQualifiedTutorAndSubject() {
  const subject = await db.subject.create({
    data: {
      name: "Physics",
      baseName: "Physics",
      active: true,
    },
  });
  const tutor = await db.tutor.create({
    data: {
      englishName: "Isaac Newton",
      firstName: "Isaac",
      lastName: "Newton",
      username: "inewton",
      email: "newton@example.test",
      status: "ACTIVE",
    },
  });
  await db.tutorQualification.create({
    data: {
      tutorId: tutor.id,
      subjectId: subject.id,
      approvedById: HEAD_ID,
      status: "APPROVED",
      grants: { create: { subjectId: subject.id } },
    },
  });
  return { subject, tutor };
}

describe("Post-1545 Admin Modules, Registration Codes, School Departure & Tutors Application reliability (PG16)", () => {
  beforeEach(async () => {
    assertIsolatedTestDatabase(process.env.DATABASE_URL);
    resetRateLimitsForTest();
    await resetTestDatabase(db);
    smtp.configured = true;
    smtp.production = true;
    smtp.send.mockReset().mockResolvedValue({
      accepted: ["invitee@example.test"],
      rejected: [],
    });
    delete (globalThis as { mailTransports?: unknown }).mailTransports;
    vi.stubEnv("AUTH_URL", "https://school.example.test");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await seedBaseFixtures();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetRateLimitsForTest();
    delete (globalThis as { mailTransports?: unknown }).mailTransports;
  });

  afterAll(async () => {
    try {
      await resetTestDatabase(db);
    } finally {
      await db.$disconnect();
    }
  });

  describe("REL-1: Registration-code email receipt accuracy, DELIVERY_FAILED audit, and DB error propagation", () => {
    it("returns emailed: false and records EmailDelivery / DELIVERY_FAILED audit when SMTP fails", async () => {
      smtp.send.mockImplementationOnce(async () => {
        expect(databaseScope.getStore()).toBeUndefined();
        expect(await db.registrationCode.count()).toBe(1);
        throw new Error("Synthetic SMTP failure");
      });

      const res = await callerFor().admin.issueRegistrationCode({
        kind: "TUTOR",
        email: "invitee@example.test",
        label: "Invitee",
      });

      expect(res.emailed).toBe(false);
      expect(smtp.send).toHaveBeenCalledTimes(1);
      expect(await db.registrationCode.count()).toBe(1);
      expect(
        await db.auditLog.count({
          where: {
            entity: "EmailDelivery",
            operation: "admin.issueRegistrationCode",
            details: { path: ["outcome"], equals: "DELIVERY_FAILED" },
          },
        }),
      ).toBe(1);
    });

    it("returns emailed: true after commit when SMTP succeeds and writes no DELIVERY_FAILED audit", async () => {
      smtp.send.mockImplementationOnce(async () => {
        expect(databaseScope.getStore()).toBeUndefined();
        expect(await db.registrationCode.count()).toBe(1);
        return { accepted: ["invitee@example.test"], rejected: [] };
      });

      const res = await callerFor().admin.issueRegistrationCode({
        kind: "TUTOR",
        email: "invitee@example.test",
        label: "Invitee",
      });

      expect(res.emailed).toBe(true);
      expect(smtp.send).toHaveBeenCalledTimes(1);
      expect(
        await db.auditLog.count({
          where: {
            entity: "EmailDelivery",
            operation: "admin.issueRegistrationCode",
          },
        }),
      ).toBe(0);
    });

    it("propagates database errors from getProgramTimeZone / verifiedRecipientEmailLocale instead of swallowing them", async () => {
      const brokenClient = {
        programSettings: {
          findUnique: vi.fn().mockRejectedValue(
            Object.assign(new Error("Simulated DB serialization error"), {
              code: "40001",
            }),
          ),
        },
        accountEmail: {
          findUnique: vi.fn().mockResolvedValue(null),
        },
      } as unknown as DomainDb;

      await expect(
        deliverRegistrationCodeEmail(
          {
            email: "invitee@example.test",
            code: "ABCDE",
            kind: "TUTOR",
            expiresAt: new Date(Date.now() + 86_400_000),
          },
          brokenClient,
        ),
      ).rejects.toThrow("Simulated DB serialization error");
    });
  });

  describe("REL-2: Unique-constraint conflicts return CONFLICT and duplicate tuteeIds are deduplicated", () => {
    it("rejects duplicate tutor email in admin.createTutor with CONFLICT (case-insensitive)", async () => {
      await callerFor().admin.createTutor({
        firstName: "Ada",
        lastName: "Lovelace",
        email: "ada@example.test",
        status: "ACTIVE",
      });

      await expect(
        callerFor().admin.createTutor({
          firstName: "Ada",
          lastName: "Byron",
          email: "ADA@example.test",
          status: "ACTIVE",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("rejects duplicate subject level name in createSubjectLevel and updateSubjectLevel with CONFLICT", async () => {
      const honors = await callerFor().admin.createSubjectLevel({
        name: "Honors",
        prefix: "Honors",
        rank: 1,
      });
      const ap = await callerFor().admin.createSubjectLevel({
        name: "AP",
        prefix: "AP",
        rank: 2,
      });

      await expect(
        callerFor().admin.createSubjectLevel({
          name: "Honors",
          prefix: "H",
          rank: 3,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      await expect(
        callerFor().admin.updateSubjectLevel({
          id: ap.id,
          name: honors.name,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("deduplicates repeated tuteeIds in admin.createPairing and admin.updatePairing without P2002", async () => {
      const { subject, tutor } = await seedQualifiedTutorAndSubject();
      const slot = await db.timeSlot.create({
        data: {
          label: "Mon 15:30",
          dayOfWeek: 1,
          startMin: 930,
          endMin: 990,
          active: true,
        },
      });
      const [tuteeA, tuteeB] = await Promise.all([
        db.tutee.create({
          data: {
            englishName: "Student Alpha",
            status: "ACTIVE",
            intakeTermId: ACTIVE_TERM_ID,
          },
        }),
        db.tutee.create({
          data: {
            englishName: "Student Beta",
            status: "ACTIVE",
            intakeTermId: ACTIVE_TERM_ID,
          },
        }),
      ]);

      const created = await callerFor().admin.createPairing({
        tutorId: tutor.id,
        timeSlotId: slot.id,
        roomMode: "NONE",
        subject: subject.name,
        subjectId: subject.id,
        tuteeIds: [tuteeB.id, tuteeA.id, tuteeB.id, tuteeA.id],
      });

      const createdLinks = await db.pairingTutee.findMany({
        where: { pairingId: created.id },
        select: { tuteeId: true },
        orderBy: { tuteeId: "asc" },
      });
      expect(createdLinks.map((row) => row.tuteeId)).toEqual(
        [tuteeA.id, tuteeB.id].sort(),
      );

      await callerFor().admin.updatePairing({
        id: created.id,
        tutorId: tutor.id,
        timeSlotId: slot.id,
        roomMode: "NONE",
        subject: subject.name,
        subjectId: subject.id,
        tuteeIds: [tuteeA.id, tuteeA.id, tuteeB.id],
      });

      const updatedLinks = await db.pairingTutee.findMany({
        where: { pairingId: created.id },
        select: { tuteeId: true },
        orderBy: { tuteeId: "asc" },
      });
      expect(updatedLinks.map((row) => row.tuteeId)).toEqual(
        [tuteeA.id, tuteeB.id].sort(),
      );
    });
  });

  describe("REL-3: admin.deleteTimeSlot handles RoomAllowedSlot active-pairing trigger and missing slots cleanly", () => {
    it("returns CONFLICT when deleting a slot authorizing a restricted room with an active confirmed pairing (timeSlotId: null)", async () => {
      const { subject, tutor } = await seedQualifiedTutorAndSubject();
      const slot = await db.timeSlot.create({
        data: {
          label: "Tue 15:30",
          dayOfWeek: 2,
          startMin: 930,
          endMin: 990,
          active: true,
        },
      });
      const room = await db.room.create({
        data: {
          name: "Room 301",
          programOrder: 0,
          restrictToAllowedSlots: true,
          allowedSlots: { create: { slotId: slot.id } },
        },
      });
      await db.pairing.create({
        data: {
          tutorId: tutor.id,
          termId: ACTIVE_TERM_ID,
          roomId: room.id,
          roomMode: "FIXED",
          timeSlotId: null,
          subject: subject.name,
          scheduleConfirmed: true,
          dayOfWeek: slot.dayOfWeek,
          startMin: slot.startMin,
          endMin: slot.endMin,
        },
      });

      await expect(
        callerFor().admin.deleteTimeSlot({ id: slot.id }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(
        await db.timeSlot.findUnique({ where: { id: slot.id } }),
      ).not.toBeNull();
    });

    it("returns NOT_FOUND when deleting a nonexistent time slot", async () => {
      await expect(
        callerFor().admin.deleteTimeSlot({ id: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  describe("REL-4: Foreign-key inputs and inactive-term guards return domain errors instead of P2003", () => {
    it("rejects missing termId (NOT_FOUND) and inactive termId (BAD_REQUEST) in admin.assignTuteeToTutor", async () => {
      const { subject, tutor } = await seedQualifiedTutorAndSubject();
      const tutee = await db.tutee.create({
        data: {
          englishName: "Learner One",
          status: "PENDING",
          intakeTermId: ACTIVE_TERM_ID,
          firstChoiceId: subject.id,
        },
      });

      await expect(
        callerFor().admin.assignTuteeToTutor({
          tuteeId: tutee.id,
          tutorId: tutor.id,
          termId: MISSING_ID,
          subject: subject.name,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      await expect(
        callerFor().admin.assignTuteeToTutor({
          tuteeId: tutee.id,
          tutorId: tutor.id,
          termId: INACTIVE_TERM_ID,
          subject: subject.name,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("rejects unknown subject choices and duplicate first/second choices in admin.createTutee and admin.updateTutee", async () => {
      const subject = await db.subject.create({
        data: { name: "Chemistry", baseName: "Chemistry", active: true },
      });

      await expect(
        callerFor().admin.createTutee({
          englishName: "Bad Subject Tutee",
          status: "ACTIVE",
          firstChoiceId: MISSING_ID,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      await expect(
        callerFor().admin.createTutee({
          englishName: "Duplicate Choice Tutee",
          status: "ACTIVE",
          firstChoiceId: subject.id,
          secondChoiceId: subject.id,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      const tutee = await callerFor().admin.createTutee({
        englishName: "Valid Tutee",
        status: "ACTIVE",
        firstChoiceId: subject.id,
      });

      await expect(
        callerFor().admin.updateTutee({
          id: tutee.id,
          expectedUpdatedAt: tutee.updatedAt,
          englishName: tutee.englishName,
          status: "ACTIVE",
          secondChoiceId: MISSING_ID,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("rejects missing termId in admin.createMeeting and missing tutorId in admin.recordMeetingAttendance", async () => {
      await expect(
        callerFor().admin.createMeeting({
          title: "Kickoff Meeting",
          date: new Date("2026-09-15T08:00:00.000Z"),
          termId: MISSING_ID,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      const meeting = await callerFor().admin.createMeeting({
        title: "Valid Meeting",
        date: new Date("2026-09-15T08:00:00.000Z"),
        termId: ACTIVE_TERM_ID,
      });

      await expect(
        callerFor().admin.recordMeetingAttendance({
          meetingId: meeting.id,
          entries: [{ tutorId: MISSING_ID, status: "PRESENT" }],
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  describe("REL-5: Nonexistent targets return NOT_FOUND and demoted actors receive FORBIDDEN without existence oracles", () => {
    it("returns NOT_FOUND across admin governance, departure, codes, meetings, announcements, catalogue, rosters, scheduling, and applications", async () => {
      const api = callerFor();
      const baseMembership = {
        viewer: false,
        rank: "NONE" as const,
        tutor: false,
        tutee: false,
        crew: false,
        translator: false,
      };

      await expect(
        api.admin.suspendUser({ userId: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.reinstateUser({ userId: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.setUserCanTranslate({
          userId: MISSING_ID,
          canTranslate: true,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.setUserCanTutor({ userId: MISSING_ID, canTutor: true }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.setUserRole({
          userId: MISSING_ID,
          role: "COORDINATOR",
          confirmPassword: HEAD_PASSWORD,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.setMemberships({
          userId: MISSING_ID,
          membership: baseMembership,
          confirmPassword: HEAD_PASSWORD,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.transferHead({
          userId: MISSING_ID,
          confirmPassword: HEAD_PASSWORD,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.updateTutor({ id: MISSING_ID, status: "ACTIVE" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.departure.setState({
          userId: MISSING_ID,
          action: "GRADUATED",
          expectedRevision: 0,
          explanation: "Missing target departure check",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.revokeRegistrationCode({ id: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.updateAccountAcademics({
          userId: MISSING_ID,
          status: "REPORTED",
          gradeLevel: 10,
          expectedSchoolYear: "26-27",
          expectedProfileVersion: 0,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.updateAccountProfile({
          userId: MISSING_ID,
          name: "Missing Account",
          alternativeNames: null,
          expectedProfileVersion: 0,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.deleteMeeting({ id: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.updateAnnouncement({ id: MISSING_ID, title: "Updated" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.deleteAnnouncement({ id: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.updateSubjectLevel({ id: MISSING_ID, name: "Missing Level" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.deleteSubjectLevel({ id: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.updateSubject({
          id: MISSING_ID,
          name: "Missing Subject",
          active: true,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.deleteSubject({ id: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.deleteTutee({ id: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.cancelTuteeOptOut({ requestId: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.reinstateTutee({ requestId: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.updatePairing({
          id: MISSING_ID,
          tutorId: MISSING_ID,
          timeSlotId: MISSING_ID,
          subject: "Physics",
          tuteeIds: [],
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.deletePairing({ id: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.updateTimeSlot({
          id: MISSING_ID,
          label: "Missing Slot",
          dayOfWeek: 1,
          startMin: 930,
          endMin: 990,
          active: true,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        api.admin.deleteApplication({ id: MISSING_ID }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("rejects demoted actors calling departure.setState, updateTutor, and transferHead with missing IDs with FORBIDDEN (no P2025/NOT_FOUND oracle)", async () => {
      await expect(
        changeSchoolDeparture(
          db,
          {
            userId: MISSING_ID,
            action: "GRADUATED",
            expectedRevision: 0,
            explanation: "Unauthorized departure attempt",
          },
          DEMOTED_ID,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        updateTutor(
          db,
          { role: "HEAD", user: { id: DEMOTED_ID, name: "Demoted Staff" } },
          { id: MISSING_ID, status: "ACTIVE" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        transferHead(
          db,
          { id: DEMOTED_ID, name: "Demoted Staff" },
          { userId: MISSING_ID, confirmPassword: HEAD_PASSWORD },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const staleDemotedApi = callerFor(DEMOTED_ID, "HEAD");
      await expect(
        staleDemotedApi.departure.setState({
          userId: MISSING_ID,
          action: "GRADUATED",
          expectedRevision: 0,
          explanation: "Stale session departure attempt",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        staleDemotedApi.admin.updateTutor({
          id: MISSING_ID,
          status: "ACTIVE",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        staleDemotedApi.admin.transferHead({
          userId: MISSING_ID,
          confirmPassword: HEAD_PASSWORD,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("REL-6: listAccountsDirectory backfills missing usernames sequentially in canonical lock order", () => {
    it("succeeds inside a transaction under SHBS_LOCK_DAG_ASSERT=1 with multiple accounts missing usernames", async () => {
      await db.user.createMany({
        data: [
          {
            id: "c1545-user-z-missing",
            name: "Zeta Coordinator",
            email: "zeta@example.test",
            username: null,
            role: "COORDINATOR",
            emailVerifiedAt: VERIFIED_AT,
          },
          {
            id: "c1545-user-B-missing",
            name: "Beta Coordinator",
            email: "beta@example.test",
            username: null,
            role: "COORDINATOR",
            emailVerifiedAt: VERIFIED_AT,
          },
          {
            id: "c1545-user-a-missing",
            name: "Alpha Coordinator",
            email: "alpha@example.test",
            username: null,
            role: "ADMIN",
            emailVerifiedAt: VERIFIED_AT,
          },
        ],
      });

      vi.stubEnv("SHBS_LOCK_DAG_ASSERT", "1");
      const directory = await inTransaction(db, (tx) =>
        listAccountsDirectory(tx, { id: HEAD_ID, role: "HEAD" }),
      );

      expect(directory.rows.length).toBeGreaterThanOrEqual(3);
      const backfilled = await db.user.findMany({
        where: {
          id: {
            in: [
              "c1545-user-z-missing",
              "c1545-user-B-missing",
              "c1545-user-a-missing",
            ],
          },
        },
        select: { id: true, username: true },
      });
      expect(backfilled).toHaveLength(3);
      for (const row of backfilled) {
        expect(row.username).toBeTruthy();
      }
    });
  });

  describe("REL-7 & R5-05: Transactional audit logs and notifications stay atomic inside transactions", () => {
    it("writes transferHead AuditLog atomically inside its transaction when called directly outside databaseScope", async () => {
      await expect(
        inTransaction(db, async (tx) => {
          await transferHead(
            tx,
            { id: HEAD_ID, name: "Synthetic Head" },
            { userId: ADMIN_ID, confirmPassword: HEAD_PASSWORD },
          );
          const insideCount = await tx.auditLog.count({
            where: {
              operation: "admin.transferHead",
              entity: "User",
              entityId: ADMIN_ID,
            },
          });
          expect(insideCount).toBe(1);
          throw new Error("ROLLBACK_TRANSFER_CHECK");
        }),
      ).rejects.toThrow("ROLLBACK_TRANSFER_CHECK");

      expect(
        await db.auditLog.count({
          where: {
            operation: "admin.transferHead",
            entity: "User",
            entityId: ADMIN_ID,
          },
        }),
      ).toBe(0);

      await transferHead(
        db,
        { id: HEAD_ID, name: "Synthetic Head" },
        { userId: ADMIN_ID, confirmPassword: HEAD_PASSWORD },
      );
      expect(
        await db.auditLog.count({
          where: {
            operation: "admin.transferHead",
            entity: "User",
            entityId: ADMIN_ID,
          },
        }),
      ).toBe(1);
      expect(
        (await db.user.findUniqueOrThrow({ where: { id: ADMIN_ID } })).role,
      ).toBe("HEAD");
      expect(
        (await db.user.findUniqueOrThrow({ where: { id: HEAD_ID } })).role,
      ).toBe("ADMIN");
    });

    it("writes createTutor admin notifications atomically inside the transaction", async () => {
      await expect(
        inTransaction(db, async (tx) => {
          await createTutor(
            tx,
            { role: "HEAD", user: { id: HEAD_ID, name: "Synthetic Head" } },
            {
              firstName: "Marie",
              lastName: "Curie",
              email: "curie@example.test",
              status: "ACTIVE",
            },
          );
          expect(
            await tx.notification.count({ where: { userId: ADMIN_ID } }),
          ).toBe(1);
          throw new Error("ROLLBACK_TUTOR_NOTIFY");
        }),
      ).rejects.toThrow("ROLLBACK_TUTOR_NOTIFY");

      expect(
        await db.notification.count({ where: { userId: ADMIN_ID } }),
      ).toBe(0);
    });

    it("writes sendTutorSetup audit log atomically through the passed database handle", async () => {
      const tutor = await db.tutor.create({
        data: {
          englishName: "Setup Tutor",
          email: "setup-tutor@example.test",
          status: "ACTIVE",
        },
      });
      await db.user.create({
        data: {
          id: "c154500000000000000000050",
          name: "Setup Tutor",
          username: "setuptutor",
          email: "setup-tutor@example.test",
          role: "TUTOR",
          tutorId: tutor.id,
          emailVerifiedAt: VERIFIED_AT,
        },
      });

      const receipt = await sendTutorSetup(
        db,
        { role: "HEAD", user: { id: HEAD_ID, name: "Synthetic Head" } },
        { tutorId: tutor.id },
      );
      expect(receipt).toEqual({ emailed: true });
      expect(
        await db.auditLog.count({
          where: {
            operation: "admin.sendTutorSetup",
            entity: "Tutor",
            entityId: tutor.id,
          },
        }),
      ).toBe(1);
    });

    it("R5-05: writes assignApplicationInterviewers panelist notifications atomically inside the transaction", async () => {
      const subject = await db.subject.create({
        data: { name: "Biology", baseName: "Biology", active: true },
      });
      const [chairTutor, panelTutorA, panelTutorB] = await Promise.all([
        db.tutor.create({
          data: {
            englishName: "Chair Tutor",
            username: "chairtutor",
            email: "chair@example.test",
            status: "ACTIVE",
          },
        }),
        db.tutor.create({
          data: {
            englishName: "Panel Tutor A",
            username: "panela",
            email: "panela@example.test",
            status: "ACTIVE",
          },
        }),
        db.tutor.create({
          data: {
            englishName: "Panel Tutor B",
            username: "panelb",
            email: "panelb@example.test",
            status: "ACTIVE",
          },
        }),
      ]);
      await db.user.update({
        where: { id: HEAD_ID },
        data: { tutorId: chairTutor.id },
      });
      const [panelUserA, panelUserB] = await Promise.all([
        db.user.create({
          data: {
            name: "Panel Tutor A",
            username: "panela",
            email: "panela@example.test",
            role: "TUTOR",
            tutorId: panelTutorA.id,
            emailVerifiedAt: VERIFIED_AT,
          },
        }),
        db.user.create({
          data: {
            name: "Panel Tutor B",
            username: "panelb",
            email: "panelb@example.test",
            role: "TUTOR",
            tutorId: panelTutorB.id,
            emailVerifiedAt: VERIFIED_AT,
          },
        }),
      ]);
      await db.tutorQualification.create({
        data: {
          tutorId: chairTutor.id,
          subjectId: subject.id,
          approvedById: HEAD_ID,
          status: "APPROVED",
          grants: { create: { subjectId: subject.id } },
        },
      });
      const app = await db.tutorApplication.create({
        data: {
          name: "New Applicant",
          email: "applicant@example.test",
          type: "INITIAL",
          status: "PENDING",
          subjectIntents: { create: { subjectId: subject.id } },
        },
      });

      await expect(
        inTransaction(db, async (tx) => {
          await assignApplicationInterviewers(
            tx,
            { userId: HEAD_ID, role: "HEAD", tutorId: chairTutor.id },
            {
              applicationId: app.id,
              tutorIds: [chairTutor.id, panelTutorA.id, panelTutorB.id],
              headTutorId: chairTutor.id,
              expectedUpdatedAt: app.updatedAt,
            },
          );
          expect(
            await tx.notification.count({
              where: {
                userId: { in: [HEAD_ID, panelUserA.id, panelUserB.id] },
              },
            }),
          ).toBe(3);
          throw new Error("ROLLBACK_PANEL_NOTIFY");
        }),
      ).rejects.toThrow("ROLLBACK_PANEL_NOTIFY");

      expect(
        await db.notification.count({
          where: { userId: { in: [HEAD_ID, panelUserA.id, panelUserB.id] } },
        }),
      ).toBe(0);
    });
  });
});
