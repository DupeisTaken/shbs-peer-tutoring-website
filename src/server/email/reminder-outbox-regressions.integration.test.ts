import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailMessage } from "./sender";

const mail = vi.hoisted(() => ({
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
}));

vi.mock("./sender", () => ({
  emailSender: { send: mail.send },
  isEmailDeliveryAvailable: () => true,
  isEmailConfigured: () => true,
  verifyEmailTransport: vi.fn(),
}));

import { db } from "~/server/db";
import { EMAIL_NOTIFICATIONS_SETTING_LOCK } from "~/server/lock-keys";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { writeEmailNotifications } from "~/server/program/settings-writers";
import {
  issueSchoolHoursToken,
  schoolHoursTokenHash,
} from "~/server/school-hours-link";
import { admitSchoolHoursDelivery } from "~/server/school-hours-delivery";
import { scheduleSchoolHoursRecipientReminder } from "~/server/school-hours-recipient";
import { issueSchoolHoursRecipientToken } from "~/server/school-hours-recipient-token";
import { lockEntity } from "~/server/transactions";
import { resetTestDatabase } from "~/test/db-reset";
import { queueAccountRequirementsReminders } from "./account-requirements-reminders";
import {
  deliverNotifications,
  drainNotificationQueue,
} from "./delivery-handlers";
import { queueEventReminders } from "./event-reminders";
import { unsubscribeFromEmail } from "./unsubscribe";
import { createUnsubscribeToken } from "./unsubscribe-token";
import { queueWeeklyScheduleReminders } from "./weekly-schedule-reminders";

async function seedProgram(timeZone = "Asia/Shanghai") {
  await db.programSettings.upsert({
    where: { id: "program" },
    create: {
      id: "program",
      emailNotificationsEnabled: true,
      timeZone,
      notificationLocks: {},
    },
    update: {
      emailNotificationsEnabled: true,
      timeZone,
      notificationLocks: {},
    },
  });
  for (const key of ["MEETINGS", "INTERVIEWS", "CREW", "SERVICE_HOURS"] as const) {
    await db.programFeature.upsert({
      where: { key },
      create: { key, enabled: true },
      update: { enabled: true, pendingEnabled: null },
    });
  }
}

async function createAdmin(prefix: string) {
  const email = `${prefix}-admin@example.test`;
  const user = await db.user.create({
    data: {
      email,
      emailVerifiedAt: new Date(),
      role: "ADMIN",
      name: "Admin User",
      firstName: "Admin",
      lastName: "User",
      username: `${prefix}_admin`,
    },
  });
  await db.accountEmail.upsert({
    where: { email },
    create: { userId: user.id, email, verifiedAt: new Date() },
    update: { userId: user.id, verifiedAt: new Date() },
  });
  return user;
}

async function createTutorAccount(prefix: string, index = 0) {
  const email = `${prefix}-tutor-${index}@example.test`;
  const tutor = await db.tutor.create({
    data: {
      englishName: `Tutor ${index}`,
      email,
      status: "ACTIVE",
      preferredAssignedBlocks: 2,
      workloadPreferenceVersion: 1,
    },
  });
  const user = await db.user.create({
    data: {
      email,
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      name: `Tutor ${index}`,
      firstName: "Tutor",
      lastName: `Member${index}`,
      username: `${prefix}_tutor_${index}`,
      tutorId: tutor.id,
      emailEventReminders: true,
    },
  });
  await db.accountEmail.upsert({
    where: { email },
    create: { userId: user.id, email, verifiedAt: new Date() },
    update: { userId: user.id, verifiedAt: new Date() },
  });
  return { tutor, user };
}

beforeEach(async () => {
  vi.stubEnv("AUTH_URL", "https://school.example.test");
  vi.stubEnv(
    "AUTH_SECRET",
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  );
  mail.send.mockReset().mockResolvedValue(undefined);
  await resetTestDatabase(db);
  await seedProgram();
});

afterAll(async () => {
  try {
    await resetTestDatabase(db);
  } finally {
    vi.unstubAllEnvs();
    await db.$disconnect();
  }
});

describe("Domain 4 reminder outbox, lock ordering, and notification regressions", () => {
  it("D4-Bug 1: unsubscribeFromEmail obeys canonical username-namespace -> email-notifications-setting order without deadlocks", async () => {
    const admin = await createAdmin("d4b1");
    const { user: tutorUser } = await createTutorAccount("d4b1", 1);

    const delivery = await db.emailDelivery.create({
      data: {
        userId: tutorUser.id,
        recipient: tutorUser.email,
        category: "reminder",
        preferenceTopic: "reminders",
        event: "meeting_upcoming",
        status: "SENT",
      },
    });
    const token = createUnsubscribeToken(delivery.id);

    // Deterministic barrier: Tx A holds username-namespace before acquiring
    // email-notifications-setting while real unsubscribeFromEmail runs concurrently.
    let signalNamespaceHeld!: () => void;
    const namespaceHeld = new Promise<void>((resolve) => {
      signalNamespaceHeld = resolve;
    });

    const txA = db.$transaction(async (tx) => {
      await lockUsernameNamespace(tx);
      signalNamespaceHeld();
      await new Promise((resolve) => setTimeout(resolve, 60));
      await lockEntity(tx, EMAIL_NOTIFICATIONS_SETTING_LOCK);
      return "txA-ok";
    });

    const txB = (async () => {
      await namespaceHeld;
      return unsubscribeFromEmail(token, "category", db);
    })();

    const [resA, resB] = await Promise.all([txA, txB]);
    expect(resA).toBe("txA-ok");
    expect(resB).toMatchObject({
      status: "unsubscribed",
      category: "reminders",
    });

    // Repeated real-DB concurrent races between writeEmailNotifications and unsubscribeFromEmail.
    for (let round = 0; round < 5; round++) {
      await db.programSettings.update({
        where: { id: "program" },
        data: { emailNotificationsEnabled: true },
      });
      await db.user.update({
        where: { id: tutorUser.id },
        data: { emailEventReminders: true },
      });
      await db.notificationPreference.deleteMany({
        where: { userId: tutorUser.id },
      });
      const [settingsRes, unsubRes] = await Promise.all([
        writeEmailNotifications(db, admin.id, {
          enabled: false,
          expectedEnabled: true,
        }),
        unsubscribeFromEmail(token, "category", db),
      ]);
      expect(settingsRes).toEqual({ ok: true });
      expect(unsubRes.status).toBe("unsubscribed");
    }
  });

  it("D4-Bug 2: parallel CHANNEL_CONCURRENCY=3 drain delivers 12 sibling event reminders in one pass with zero self-deferrals", async () => {
    for (let i = 0; i < 12; i++) {
      await createTutorAccount("d4b2", i);
    }
    const now = new Date();
    const startsAt = new Date(now.getTime() + 58 * 60_000);
    await db.tutorMeeting.create({
      data: { title: "All-Tutors Concurrent Sync", date: startsAt },
    });

    const queued = await queueEventReminders(db, now);
    expect(queued).toBe(12);

    const drained = await drainNotificationQueue();
    expect(drained).toBe(12);
    expect(mail.send).toHaveBeenCalledTimes(12);

    const rows = await db.emailDelivery.findMany({
      where: { category: "reminder" },
    });
    expect(rows).toHaveLength(12);
    expect(rows.every((row) => row.status === "SENT")).toBe(true);
  });

  it("D4-Bug 3: bulk-skip clears leaseUntil and reminder revival recovers expired zombie leases while respecting active leases and attempted rows", async () => {
    const admin = await createAdmin("d4b3");
    const { user: tutorA } = await createTutorAccount("d4b3", 1);
    const { user: tutorB } = await createTutorAccount("d4b3", 2);
    const { user: tutorC } = await createTutorAccount("d4b3", 3);

    const now = new Date();
    const startsAt = new Date(now.getTime() + 59 * 60_000);
    await db.tutorMeeting.create({
      data: { title: "Toggle Recovery Meeting", date: startsAt },
    });

    expect(await queueEventReminders(db, now)).toBe(3);
    const rowA = await db.emailDelivery.findFirstOrThrow({
      where: { userId: tutorA.id, category: "reminder" },
    });
    const rowB = await db.emailDelivery.findFirstOrThrow({
      where: { userId: tutorB.id, category: "reminder" },
    });
    const rowC = await db.emailDelivery.findFirstOrThrow({
      where: { userId: tutorC.id, category: "reminder" },
    });

    // Simulate active worker leases before disabling email notifications.
    const futureLease = new Date(now.getTime() + 5 * 60_000);
    await db.emailDelivery.update({
      where: { id: rowA.id },
      data: { leaseUntil: futureLease },
    });

    await writeEmailNotifications(db, admin.id, {
      enabled: false,
      expectedEnabled: true,
    });
    const skippedA = await db.emailDelivery.findUniqueOrThrow({
      where: { id: rowA.id },
    });
    expect(skippedA.status).toBe("SKIPPED");
    expect(skippedA.leaseUntil).toBeNull();

    // Also verify deliverNotifications bulk-skip path clears leaseUntil when disabled
    // (pair with an unleased PENDING row so the idle guard enters the sweep).
    await db.emailDelivery.update({
      where: { id: rowB.id },
      data: { status: "PENDING", leaseUntil: futureLease, completedAt: null },
    });
    const unleasedInfo = await db.emailDelivery.create({
      data: {
        userId: tutorB.id,
        recipient: tutorB.email,
        category: "info",
        preferenceTopic: "account_updates",
        event: "program_update",
        status: "PENDING",
      },
    });
    await deliverNotifications(10);
    const skippedB = await db.emailDelivery.findUniqueOrThrow({
      where: { id: rowB.id },
    });
    expect(skippedB.status).toBe("SKIPPED");
    expect(skippedB.leaseUntil).toBeNull();
    expect(
      (
        await db.emailDelivery.findUniqueOrThrow({
          where: { id: unleasedInfo.id },
        })
      ).status,
    ).toBe("SKIPPED");

    // Simulate a legacy zombie row with an expired non-null leaseUntil on rowB,
    // and an already-attempted SKIPPED row on rowC (must NEVER revive).
    await db.emailDelivery.update({
      where: { id: rowB.id },
      data: { leaseUntil: new Date(now.getTime() - 10_000) },
    });
    await db.emailDelivery.update({
      where: { id: rowC.id },
      data: { attemptStartedAt: now },
    });

    await writeEmailNotifications(db, admin.id, {
      enabled: true,
      expectedEnabled: false,
    });

    const revivedCount = await queueEventReminders(db, now);
    expect(revivedCount).toBe(2);

    const [afterA, afterB, afterC] = await Promise.all([
      db.emailDelivery.findUniqueOrThrow({ where: { id: rowA.id } }),
      db.emailDelivery.findUniqueOrThrow({ where: { id: rowB.id } }),
      db.emailDelivery.findUniqueOrThrow({ where: { id: rowC.id } }),
    ]);
    expect(afterA).toMatchObject({ status: "PENDING", leaseUntil: null });
    expect(afterB).toMatchObject({ status: "PENDING", leaseUntil: null });
    expect(afterC.status).toBe("SKIPPED");

    const delivered = await deliverNotifications(10);
    expect(delivered).toBe(2);
    expect(mail.send).toHaveBeenCalledTimes(2);
  });

  it("D4-Bug 4: weekly_schedule and account_requirements revive unattempted SKIPPED rows after OFF->ON toggle while keeping terminal/attempted rows immutable", async () => {
    const admin = await createAdmin("d4b4");
    const { user: tutorA } = await createTutorAccount("d4b4", 1);
    const { user: tutorB } = await createTutorAccount("d4b4", 2);

    await db.term.create({
      data: {
        name: "2026-2027 Q1",
        schoolYear: "2026-2027",
        quarter: "Q1",
        active: true,
        startDate: new Date("2026-09-01T00:00:00Z"),
        endDate: new Date("2027-06-30T00:00:00Z"),
      },
    });
    // Sunday 2027-01-10 16:05 Asia/Shanghai = 08:05 UTC; meeting Tuesday 2027-01-12
    const sunday1605 = new Date("2027-01-10T08:05:00Z");
    const sunday1615 = new Date("2027-01-10T08:15:00Z");
    await db.tutorMeeting.create({
      data: {
        title: "Next Week Tutor Sync",
        date: new Date("2027-01-12T07:00:00Z"),
      },
    });

    expect(await queueWeeklyScheduleReminders(db, sunday1605)).toBe(2);
    const weeklyA = await db.emailDelivery.findFirstOrThrow({
      where: { userId: tutorA.id, category: "weekly_schedule" },
    });
    const weeklyB = await db.emailDelivery.findFirstOrThrow({
      where: { userId: tutorB.id, category: "weekly_schedule" },
    });
    // Mark tutorB's weekly row SENT to verify terminal immutability.
    await db.emailDelivery.update({
      where: { id: weeklyB.id },
      data: { status: "SENT", attempts: 1, attemptStartedAt: sunday1605, completedAt: sunday1605 },
    });

    await writeEmailNotifications(db, admin.id, {
      enabled: false,
      expectedEnabled: true,
    });
    expect(
      (await db.emailDelivery.findUniqueOrThrow({ where: { id: weeklyA.id } }))
        .status,
    ).toBe("SKIPPED");

    await writeEmailNotifications(db, admin.id, {
      enabled: true,
      expectedEnabled: false,
    });
    expect(await queueWeeklyScheduleReminders(db, sunday1615)).toBe(1);
    expect(
      await db.emailDelivery.findUniqueOrThrow({ where: { id: weeklyA.id } }),
    ).toMatchObject({
      status: "PENDING",
      completedAt: null,
      leaseUntil: null,
      attempts: 0,
      lastError: null,
    });
    expect(
      (await db.emailDelivery.findUniqueOrThrow({ where: { id: weeklyB.id } }))
        .status,
    ).toBe("SENT");

    // Now verify account_requirements on Monday 2027-01-11 12:05 -> 12:15 Asia/Shanghai
    await db.policyDocument.create({
      data: {
        slug: "tutor-policy",
        locale: "en",
        title: "Tutor Policy",
        body: "Policy text",
        version: "1.0",
      },
    });
    const monday1205 = new Date("2027-01-11T04:05:00Z");
    const monday1215 = new Date("2027-01-11T04:15:00Z");

    expect(await queueAccountRequirementsReminders(db, monday1205)).toBe(2);
    const acctA = await db.emailDelivery.findFirstOrThrow({
      where: { userId: tutorA.id, category: "account_requirements" },
    });
    const acctB = await db.emailDelivery.findFirstOrThrow({
      where: { userId: tutorB.id, category: "account_requirements" },
    });
    // Mark tutorB's account_requirements row CANCELLED to verify immutability.
    await db.emailDelivery.update({
      where: { id: acctB.id },
      data: { status: "CANCELLED", completedAt: monday1205 },
    });

    await writeEmailNotifications(db, admin.id, {
      enabled: false,
      expectedEnabled: true,
    });
    expect(
      (await db.emailDelivery.findUniqueOrThrow({ where: { id: acctA.id } }))
        .status,
    ).toBe("SKIPPED");

    await writeEmailNotifications(db, admin.id, {
      enabled: true,
      expectedEnabled: false,
    });
    expect(await queueAccountRequirementsReminders(db, monday1215)).toBe(1);
    expect(
      await db.emailDelivery.findUniqueOrThrow({ where: { id: acctA.id } }),
    ).toMatchObject({
      status: "PENDING",
      completedAt: null,
      leaseUntil: null,
      attempts: 0,
      lastError: null,
    });
    expect(
      (await db.emailDelivery.findUniqueOrThrow({ where: { id: acctB.id } }))
        .status,
    ).toBe("CANCELLED");
  });

  it("D4-Bug 5: future school_hours recipient reminders survive OFF->ON toggle while immediate reports block and legacy EMAIL_OFF future reminders restore", async () => {
    const admin = await createAdmin("d4b5");
    const mailboxA = "office-a@school.example";
    const mailboxB = "office-b@school.example";
    await db.schoolHoursSchedule.create({
      data: {
        id: "program",
        enabled: true,
        recipientEmails: [mailboxA, mailboxB],
        timeZone: "Asia/Shanghai",
        nextMonth: "2027-02",
      },
    });

    const reportId = `shr_${randomUUID().slice(0, 8)}`;
    const linkToken = issueSchoolHoursToken(reportId, 1);
    await db.schoolHoursReport.create({
      data: {
        id: reportId,
        scheduleId: "program",
        month: "2027-01",
        revision: 1,
        configVersion: 1,
        baselineVersion: 0,
        timeZone: "Asia/Shanghai",
        intendedRecipients: [mailboxA, mailboxB],
        contentHash: "a".repeat(64),
        generationKey: `gen_${reportId}`,
        generationHash: "b".repeat(64),
        linkVersion: 1,
        linkTokenHash: schoolHoursTokenHash(linkToken),
        snapshot: {
          version: 1,
          month: "2027-01",
          timeZone: "Asia/Shanghai",
          periodStart: "2027-01-01T00:00:00.000Z",
          periodEnd: "2027-02-01T00:00:00.000Z",
          people: [],
          totals: {
            tutoring: "0.0",
            meetings: "0.0",
            patrol: "0.0",
            total: "0.0",
          },
        },
        sourceBaseline: { version: 1, people: [], sources: [] },
      },
    });

    const rootA = await db.emailDelivery.create({
      data: {
        category: "school_hours",
        event: "school_hours_report",
        recipient: mailboxA,
        schoolHoursReportId: reportId,
        schoolHoursSendKey: "initial",
        status: "SENT",
        completedAt: new Date(),
      },
    });
    const immediateReport = await db.emailDelivery.create({
      data: {
        category: "school_hours",
        event: "school_hours_report",
        recipient: mailboxB,
        schoolHoursReportId: reportId,
        schoolHoursSendKey: "initial",
        status: "PENDING",
      },
    });

    const tokenA = issueSchoolHoursRecipientToken(
      { id: rootA.id, recipient: mailboxA, schoolHoursReportId: reportId },
      1,
    );
    const futureReminder = await scheduleSchoolHoursRecipientReminder(
      db,
      tokenA,
      { requestId: randomUUID(), localTime: "2099-01-15T10:00" },
    );

    // Pre-existing legacy future reminder that was previously marked BLOCKED (EMAIL_OFF)
    const tokenB = issueSchoolHoursRecipientToken(
      { id: immediateReport.id, recipient: mailboxB, schoolHoursReportId: reportId },
      1,
    );
    const legacyBlockedFuture = await scheduleSchoolHoursRecipientReminder(
      db,
      tokenB,
      { requestId: randomUUID(), localTime: "2099-01-16T10:00" },
    );
    await db.emailDelivery.update({
      where: { id: legacyBlockedFuture.id },
      data: {
        status: "BLOCKED",
        lastError: "EMAIL_OFF",
        completedAt: new Date(),
      },
    });

    // Disable email notifications -> immediate report becomes BLOCKED, future reminder stays PENDING.
    await writeEmailNotifications(db, admin.id, {
      enabled: false,
      expectedEnabled: true,
    });
    expect(
      await db.emailDelivery.findUniqueOrThrow({
        where: { id: immediateReport.id },
      }),
    ).toMatchObject({ status: "BLOCKED", lastError: "EMAIL_OFF" });
    expect(
      await db.emailDelivery.findUniqueOrThrow({
        where: { id: futureReminder.id },
      }),
    ).toMatchObject({ status: "PENDING", lastError: null });

    // Re-enable -> immediate report stays BLOCKED (requires explicit retry),
    // future reminder stays PENDING, and legacy EMAIL_OFF future reminder restores to PENDING.
    await writeEmailNotifications(db, admin.id, {
      enabled: true,
      expectedEnabled: false,
    });
    expect(
      await db.emailDelivery.findUniqueOrThrow({
        where: { id: immediateReport.id },
      }),
    ).toMatchObject({ status: "BLOCKED", lastError: "EMAIL_OFF" });
    expect(
      await db.emailDelivery.findUniqueOrThrow({
        where: { id: futureReminder.id },
      }),
    ).toMatchObject({ status: "PENDING", lastError: null });
    expect(
      await db.emailDelivery.findUniqueOrThrow({
        where: { id: legacyBlockedFuture.id },
      }),
    ).toMatchObject({
      status: "PENDING",
      lastError: null,
      completedAt: null,
      leaseUntil: null,
    });

    // If mail is still OFF when a reminder actually reaches due time, admission blocks it cleanly.
    const dueLease = new Date(Date.now() + 300_000);
    await db.emailDelivery.update({
      where: { id: futureReminder.id },
      data: {
        schoolHoursScheduledFor: new Date(Date.now() - 60_000),
        availableAt: new Date(Date.now() - 60_000),
        leaseUntil: dueLease,
      },
    });
    await db.programSettings.update({
      where: { id: "program" },
      data: { emailNotificationsEnabled: false },
    });
    const admitted = await admitSchoolHoursDelivery(
      db,
      futureReminder.id,
      dueLease,
      null,
    );
    expect(admitted).toBeNull();
    expect(
      await db.emailDelivery.findUniqueOrThrow({
        where: { id: futureReminder.id },
      }),
    ).toMatchObject({ status: "BLOCKED", lastError: "EMAIL_OFF" });
  });

  it("D4-Bug 6: admitReminderNotice marks withheld cancellations terminal so drainNotificationQueue drains past suspended users", async () => {
    for (let i = 0; i < 12; i++) {
      await createTutorAccount("d4b6", i);
    }

    const now = new Date();
    const startsAt = new Date(now.getTime() + 58 * 60_000);
    await db.tutorMeeting.create({
      data: { title: "Backlog Meeting", date: startsAt },
    });

    expect(await queueEventReminders(db, now)).toBe(12);
    const allRows = await db.emailDelivery.findMany({
      where: { category: "reminder" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    // Suspend the first 2 users in queue order so batch 1 encounters 2 withheld rows.
    await db.user.updateMany({
      where: { id: { in: [allRows[0]!.userId!, allRows[1]!.userId!] } },
      data: { suspendedAt: new Date() },
    });

    const drained = await drainNotificationQueue();
    expect(drained).toBe(12);
    expect(mail.send).toHaveBeenCalledTimes(10);

    const remainingPending = await db.emailDelivery.count({
      where: { category: "reminder", status: "PENDING" },
    });
    const cancelledCount = await db.emailDelivery.count({
      where: { category: "reminder", status: "CANCELLED" },
    });
    const sentCount = await db.emailDelivery.count({
      where: { category: "reminder", status: "SENT" },
    });
    expect(remainingPending).toBe(0);
    expect(cancelledCount).toBe(2);
    expect(sentCount).toBe(10);
  });
});
