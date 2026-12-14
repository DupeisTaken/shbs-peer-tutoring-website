import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { EmailMessage } from "./sender";

const mail = vi.hoisted(() => ({
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
}));
vi.mock("./sender", () => ({
  emailSender: { send: mail.send },
  isEmailDeliveryAvailable: () => true,
}));

import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import {
  ACCOUNT_REQUIREMENTS_CATEGORY,
  ACCOUNT_REQUIREMENTS_EVENT,
} from "~/lib/account-requirements-reminder";
import { currentPolicy } from "~/server/policy-acceptance";
import {
  admitAccountRequirementsDelivery,
  queueAccountRequirementsReminders,
} from "./account-requirements-reminders";
import { deliverNotifications } from "./notification-delivery";

const prefix = "acct-req-int-";
const termId = `${prefix}term`;
const slotId = `${prefix}slot`;
const tutorId = `${prefix}tutor`;
const tutorUserId = `${prefix}tutor-user`;
const tuteeId = `${prefix}tutee`;
const tuteeUserId = `${prefix}tutee-user`;
const inactiveTuteeId = `${prefix}inactive-tutee`;
const inactiveTuteeUserId = `${prefix}inactive-tutee-user`;
const crewUserId = `${prefix}crew-user`;
const allUserIds = [
  tutorUserId,
  tuteeUserId,
  inactiveTuteeUserId,
  crewUserId,
];

// Monday 2026-12-14 12:10 Asia/Shanghai = 04:10Z
const mondayNoon = new Date("2026-12-14T04:10:00.000Z");

async function cleanup() {
  await db.emailDelivery.deleteMany({
    where: { userId: { in: allUserIds } },
  });
  await db.policyAcceptance.deleteMany({
    where: { userId: { in: allUserIds } },
  });
  await db.academicProfile.deleteMany({
    where: { userId: { in: allUserIds } },
  });
  await db.studentProfileOwnership.deleteMany({
    where: { userId: { in: allUserIds } },
  });
  await db.tutorAvailability.deleteMany({
    where: { tutorId },
  });
  await db.user.deleteMany({
    where: { id: { in: allUserIds } },
  });
  await db.tutor.deleteMany({
    where: { id: tutorId },
  });
  await db.tutee.deleteMany({
    where: { id: { in: [tuteeId, inactiveTuteeId] } },
  });
  await db.timeSlot.deleteMany({
    where: { id: slotId },
  });
  await db.term.deleteMany({
    where: { id: termId },
  });
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  vi.stubEnv("AUTH_URL", "https://school.example.test");
  mail.send.mockReset().mockResolvedValue(undefined);
  await cleanup();

  await db.programFeature.upsert({
    where: { key: "CREW" },
    create: { key: "CREW", enabled: true },
    update: { enabled: true, pendingEnabled: null },
  });
  await db.programSettings.upsert({
    where: { id: "program" },
    create: {
      id: "program",
      emailNotificationsEnabled: true,
      timeZone: "Asia/Shanghai",
      nameFields: {},
    },
    update: {
      emailNotificationsEnabled: true,
      timeZone: "Asia/Shanghai",
      nameFields: {},
    },
  });
  await db.term.updateMany({ where: { active: true }, data: { active: false } });
  await db.term.create({
    data: {
      id: termId,
      name: "26-27 Q1",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  await db.timeSlot.create({
    data: {
      id: slotId,
      label: "Mon A",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 945,
      active: true,
    },
  });
  for (const slug of ["tutee-policy", "tutor-policy"] as const) {
    await db.policyDocument.upsert({
      where: { slug_locale: { slug, locale: "en" } },
      create: {
        slug,
        locale: "en",
        title: slug === "tutee-policy" ? "Tutee Policy" : "Tutor Policy",
        version: "2026.12.03",
        body: `# ${slug}\nRules apply.`,
      },
      update: {
        body: `# ${slug}\nRules apply.`,
      },
    });
  }

  // Active tutor missing username, availability, preferred sessions, and tutor-policy
  // Note: ALL optional email flags stay false — weekly compliance email must still send!
  await db.tutor.create({
    data: {
      id: tutorId,
      englishName: "Alice Tutor",
      firstName: "Alice",
      lastName: "Tutor",
      email: "acct-req-tutor@example.test",
      status: "ACTIVE",
      preferredAssignedBlocks: null,
      workloadPreferenceVersion: 0,
    },
  });
  await db.user.create({
    data: {
      id: tutorUserId,
      email: "acct-req-tutor@example.test",
      emailLocale: "zh",
      emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
      role: "TUTOR",
      name: "Alice Tutor",
      firstName: "Alice",
      lastName: "Tutor",
      username: null,
      tutorId,
      emailInfo: false,
      emailEventReminders: false,
      emailMessages: false,
    },
  });
  await db.academicProfile.create({
    data: {
      userId: tutorUserId,
      status: "REPORTED",
      gradeLevel: 11,
      schoolYear: "26-27",
      confirmedAt: new Date("2026-09-01T00:00:00Z"),
      reconfirmRequired: false,
    },
  });

  // Active tutee with complete profile, missing only tutee-policy (via ownership)
  await db.tutee.create({
    data: {
      id: tuteeId,
      englishName: "Bob Tutee",
      firstName: "Bob",
      lastName: "Tutee",
      email: "acct-req-tutee@example.test",
      status: "ACTIVE",
    },
  });
  await db.user.create({
    data: {
      id: tuteeUserId,
      email: "acct-req-tutee@example.test",
      emailLocale: "en",
      emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
      role: "STUDENT",
      name: "Bob Tutee",
      firstName: "Bob",
      lastName: "Tutee",
      username: "bobtutee99",
      tuteeMember: false,
      emailInfo: false,
      emailEventReminders: false,
    },
  });
  await db.studentProfileOwnership.create({
    data: { tuteeId, userId: tuteeUserId },
  });
  await db.academicProfile.create({
    data: {
      userId: tuteeUserId,
      status: "REPORTED",
      gradeLevel: 10,
      schoolYear: "26-27",
      confirmedAt: new Date("2026-09-01T00:00:00Z"),
      reconfirmRequired: false,
    },
  });

  // Inactive tutee missing username + policy -> must NOT be emailed
  await db.tutee.create({
    data: {
      id: inactiveTuteeId,
      englishName: "Old Tutee",
      status: "INACTIVE",
    },
  });
  await db.user.create({
    data: {
      id: inactiveTuteeUserId,
      email: "acct-req-old@example.test",
      emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
      role: "STUDENT",
      tuteeMember: true,
      studentId: inactiveTuteeId,
      username: null,
    },
  });

  // Active crew missing academics -> must be emailed
  await db.user.create({
    data: {
      id: crewUserId,
      email: "acct-req-crew@example.test",
      emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
      role: "CREW",
      crewStatus: "ACTIVE",
      name: "Cora Crew",
      firstName: "Cora",
      lastName: "Crew",
      username: "coracrew99",
      emailInfo: false,
      emailEventReminders: false,
    },
  });

  // Ensure verified primary AccountEmail rows exist for all test accounts
  for (const [uid, address] of [
    [tutorUserId, "acct-req-tutor@example.test"],
    [tuteeUserId, "acct-req-tutee@example.test"],
    [inactiveTuteeUserId, "acct-req-old@example.test"],
    [crewUserId, "acct-req-crew@example.test"],
  ] as const) {
    await db.accountEmail.upsert({
      where: { email: address },
      create: {
        email: address,
        userId: uid,
        verifiedAt: new Date("2026-09-01T00:00:00Z"),
      },
      update: {
        userId: uid,
        verifiedAt: new Date("2026-09-01T00:00:00Z"),
      },
    });
  }
});

afterAll(async () => {
  try {
    assertIsolatedTestDatabase(process.env.DATABASE_URL);
    await cleanup();
  } finally {
    vi.unstubAllEnvs();
    await db.$disconnect();
  }
});

it("queues once per week on Monday 12:00, deduplicates repeat sweeps, and sends localized mail bypassing user opt-in", async () => {
  const firstSweep = await queueAccountRequirementsReminders(db, mondayNoon);
  expect(firstSweep).toBe(3);

  // Second sweep 5 minutes later in the same Monday window creates zero duplicates
  const secondSweep = await queueAccountRequirementsReminders(
    db,
    new Date(mondayNoon.getTime() + 5 * 60_000),
  );
  expect(secondSweep).toBe(0);

  const rows = await db.emailDelivery.findMany({
    where: { userId: { in: allUserIds } },
    orderBy: { recipient: "asc" },
  });
  expect(rows).toHaveLength(3);
  expect(rows.every((r) => r.category === ACCOUNT_REQUIREMENTS_CATEGORY)).toBe(
    true,
  );
  expect(rows.every((r) => r.event === ACCOUNT_REQUIREMENTS_EVENT)).toBe(true);
  expect(rows.map((r) => r.recipient)).toEqual([
    "acct-req-crew@example.test",
    "acct-req-tutee@example.test",
    "acct-req-tutor@example.test",
  ]);

  // Freeze system time to Monday 12:15 Asia/Shanghai while draining the outbox
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-12-14T04:15:00.000Z"));
    const delivered = await deliverNotifications(10);
    expect(delivered).toBe(3);
  } finally {
    vi.useRealTimers();
  }

  expect(mail.send).toHaveBeenCalledTimes(3);
  const byTo = new Map(mail.send.mock.calls.map(([msg]) => [msg.to, msg]));

  const tutorMail = byTo.get("acct-req-tutor@example.test")!;
  expect(tutorMail.category).toBe("PROGRAM");
  expect(tutorMail.subject).toContain("请完善账号信息并确认政策");
  expect(tutorMail.text).toContain("用户名");
  expect(tutorMail.text).toContain("空闲时间");
  expect(tutorMail.text).toContain("期望辅导次数");
  expect(tutorMail.text).toContain("辅导伙伴政策");

  const tuteeMail = byTo.get("acct-req-tutee@example.test")!;
  expect(tuteeMail.subject).toContain("confirm your current program policy");
  expect(tuteeMail.text).toContain("Tutee Policy");
  expect(tuteeMail.text).not.toContain("Missing account information:");

  const crewMail = byTo.get("acct-req-crew@example.test")!;
  expect(crewMail.subject).toContain("complete your required account information");
  expect(crewMail.text).toContain("Academic Details");
  expect(crewMail.text).not.toContain("Pending policy confirmation:");

  const finalRows = await db.emailDelivery.findMany({
    where: { userId: { in: allUserIds } },
  });
  expect(finalRows.every((r) => r.status === "SENT")).toBe(true);
});

it("skips delivery during pre-SMTP admission if the member finishes their missing policy before send", async () => {
  await queueAccountRequirementsReminders(db, mondayNoon);

  const tuteePolicy = await currentPolicy(db, "tutee-policy");
  await db.policyAcceptance.create({
    data: {
      userId: tuteeUserId,
      slug: "tutee-policy",
      revision: tuteePolicy.revision,
      snapshot: tuteePolicy.documents,
      signature: "Bob Tutee",
    },
  });

  const tuteeRow = await db.emailDelivery.findFirstOrThrow({
    where: { userId: tuteeUserId },
  });
  const leaseUntil = new Date(Date.now() + 5 * 60_000);
  await db.emailDelivery.update({
    where: { id: tuteeRow.id },
    data: { leaseUntil },
  });

  const outcome: { terminal?: boolean; deferred?: boolean } = {};
  const admitted = await admitAccountRequirementsDelivery(
    db,
    tuteeRow.id,
    leaseUntil,
    null,
    outcome,
    new Date("2026-12-14T04:15:00.000Z"),
  );
  expect(admitted).toBeNull();
  expect(outcome.terminal).toBe(true);

  const refreshed = await db.emailDelivery.findUniqueOrThrow({
    where: { id: tuteeRow.id },
  });
  expect(refreshed.status).toBe("SKIPPED");
});
