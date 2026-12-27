import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import type { Session } from "next-auth";
import type { EmailMessage } from "./sender";
const mail = vi.hoisted(() => ({
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
}));
vi.mock("./sender", () => ({
  emailSender: { send: mail.send },
  isEmailDeliveryAvailable: () => true,
  isEmailConfigured: () => false,
  verifyEmailTransport: vi.fn(),
}));
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { createCaller } from "~/server/api/root";
import { announcementCandidates } from "~/server/announcement-recipients";
import { db } from "~/server/db";
import { afterCommitScope, flushCommittedEffects } from "~/server/db-scope";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { deliverNotifications } from "./notification-delivery";
import { getEmailDeliveryStatus } from "./delivery-status";
import { resendStuckEmails } from "./resend-stuck";
import { renderEmail } from "./template";
import { verifyUnsubscribeToken } from "./unsubscribe-token";
import { unsubscribeFromEmail } from "./unsubscribe";
import { withRecoveryDeliverySource } from "~/server/recovery/delivery-effects";
import {
  admitIdentityNotice,
  finishIdentityNotice,
} from "./identity-notice-admission";
import { notifyTutors } from "~/server/notifications/core";
import { notificationInAppEvent } from "~/lib/notification-details";
import { DEFAULT_PROGRAM_TIMING_SETTINGS } from "~/lib/program-timing";
import {
  WEEKLY_SCHEDULE_CATEGORY,
  WEEKLY_SCHEDULE_EVENT,
} from "./weekly-schedule-reminder";
import { weeklyScheduleReminderKey } from "./weekly-schedule-reminders";

const uid = "email192-synthetic";
async function causalNotice() {
  await db.user.update({
    where: { id: uid },
    data: { emailSecondaryRecipients: false },
  });
  await db.$transaction(async (tx) => {
    const action = await tx.recoveryAction.create({
      data: {
        kind: "INITIAL_ADMISSION",
        applicationId: `synthetic-${randomUUID()}`,
        before: {},
        after: {},
      },
    });
    await tx.recoveryTrackedEntity.create({
      data: { actionId: action.id, entity: "User", recordId: uid },
    });
    const [clock] = await tx.$queryRaw<
      Array<{ transactionId: string }>
    >`SELECT txid_current()::text AS "transactionId"`;
    await tx.recoveryEvent.create({
      data: {
        id: createHash("md5")
          .update(`${action.id}:${clock!.transactionId}`)
          .digest("hex"),
        actionId: action.id,
        transactionId: clock!.transactionId,
        kind: "ADMISSION",
      },
    });
    await tx.user.update({
      where: { id: uid },
      // This notice is messages-category; changing info preference supplies a
      // real source write without creating another account-information email.
      data: { emailInfo: false },
    });
    await withRecoveryDeliverySource(
      tx,
      { entity: "User", recordId: uid, actionId: action.id },
      () =>
        tx.notification.create({
          data: {
            userId: uid,
            title: "Synthetic causal notice",
            link: "/messages",
          },
        }),
    );
  });
  const rows = await db.emailDelivery.findMany({ where: { userId: uid } });
  expect(rows).toHaveLength(1);
  return rows[0]!;
}
beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  // The worker leases the entire queue, so isolate it from other integration suites.
  await db.emailDelivery.deleteMany();
  await db.user.deleteMany({ where: { id: uid } });
  await db.programSettings.upsert({
    where: { id: "program" },
    create: { id: "program", emailNotificationsEnabled: true },
    update: {
      emailNotificationsEnabled: true,
      timeZone: "Asia/Shanghai",
      notificationLocks: {},
      sessionResponseWindowHours:
        DEFAULT_PROGRAM_TIMING_SETTINGS.sessionResponseWindowHours,
      meetingExcuseCutoffMinutes:
        DEFAULT_PROGRAM_TIMING_SETTINGS.meetingExcuseCutoffMinutes,
    },
  });
  await db.user.create({
    data: {
      id: uid,
      email: "email192@example.test",
      role: "ADMIN",
      emailVerifiedAt: new Date(),
      emailInfo: true,
      emailMessages: true,
      emailSecondaryRecipients: true,
    },
  });
  await db.accountEmail.create({
    data: {
      userId: uid,
      email: "email192-secondary@example.test",
      verifiedAt: new Date(),
    },
  });
  mail.send.mockReset().mockResolvedValue(undefined);
});

it.each(["en", "zh"] as const)(
  "uses the account's current %s preference for already queued mail and every verified destination",
  async (locale) => {
    await db.user.update({
      where: { id: uid },
      data: { emailLocale: locale === "en" ? "zh" : "en" },
    });
    await db.notification.create({
      data: {
        userId: uid,
        event: "program_update",
        title: "PRIVATE TITLE",
        body: "PRIVATE BODY",
        link: "/admin",
      },
    });
    expect(await db.emailDelivery.count({ where: { userId: uid } })).toBe(2);
    await db.user.update({ where: { id: uid }, data: { emailLocale: locale } });
    await deliverNotifications();
    expect(mail.send).toHaveBeenCalledTimes(2);
    for (const [message] of mail.send.mock.calls) {
      expect(message.presentation?.locale).toBe(locale);
      expect(message.subject).toBe(
        locale === "en" ? "Program Update" : "项目通知",
      );
      expect(message.text).toContain(
        locale === "en" ? "You have a new program update" : "你有一条新的项目通知",
      );
      expect(message.text).not.toContain(
        locale === "en" ? "你有一条新的项目通知" : "You have a new program update",
      );
      expect(renderEmail({ brand: "School", ...message })).toContain(
        `<html lang="${locale}">`,
      );
      expect(message.text).not.toContain("PRIVATE");
    }
  },
);
afterAll(async () => {
  try {
    assertIsolatedTestDatabase(process.env.DATABASE_URL);
    await db.emailDelivery.deleteMany();
    await db.user.deleteMany({ where: { id: uid } });
  } finally {
    await db.$disconnect();
  }
});

it.each(["en", "zh"] as const)(
  "keeps %s delivery and saved personal choices separate from administrator email requirements",
  async (locale) => {
    await db.user.update({
      where: { id: uid },
      data: { emailLocale: locale, emailMessages: false },
    });
    await db.notificationPreference.create({
      data: {
        userId: uid,
        category: "messages",
        emailEnabled: false,
        badgeEnabled: false,
      },
    });
    await db.programSettings.update({
      where: { id: "program" },
      data: { notificationLocks: { messages: { emailLocked: true } } },
    });
    const createMessage = () =>
      db.notification.create({
        data: {
          userId: uid,
          event: "message_received",
          title: "PRIVATE TITLE",
          body: "PRIVATE BODY",
          link: "/messages",
        },
      });
    await createMessage();
    expect(
      await db.emailDelivery.count({
        where: { userId: uid, category: "messages", status: "PENDING" },
      }),
    ).toBe(2);
    await deliverNotifications();
    expect(mail.send).toHaveBeenCalledTimes(2);
    for (const [message] of mail.send.mock.calls) {
      expect(message.category).toBe("PROGRAM");
      expect(message.presentation?.locale).toBe(locale);
      expect(message.subject).toBe(
        locale === "en" ? "New Private Message" : "新的私信",
      );
      const guidance =
        locale === "en"
          ? "This notification category is required by the program."
          : "此类别邮件为项目必发通知。";
      expect(message.text.split(guidance)).toHaveLength(2);
      expect(message.presentation?.body?.split(guidance)).toHaveLength(2);
      expect(message.presentation?.unsubscribeLabel).toBe(
        locale === "en" ? "Manage email preferences" : "管理邮件偏好",
      );
      expect(message.text).not.toContain(
        locale === "en" ? "Unsubscribe:" : "取消订阅:",
      );
      expect(message.text).not.toContain(
        locale === "en" ? "此类别邮件" : "required by the program",
      );
      expect(message.text).not.toContain("PRIVATE");
    }
    const saved = await db.notificationPreference.findUniqueOrThrow({
      where: { userId_category: { userId: uid, category: "messages" } },
    });
    expect(saved).toMatchObject({ emailEnabled: false, badgeEnabled: false });
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: uid } })).emailMessages,
    ).toBe(false);
    await createMessage();
    await db.programSettings.update({
      where: { id: "program" },
      data: { notificationLocks: {} },
    });
    await deliverNotifications();
    expect(mail.send).toHaveBeenCalledTimes(2);
    expect(
      await db.emailDelivery.count({
        where: { userId: uid, category: "messages", status: "SKIPPED" },
      }),
    ).toBe(2);
    expect(
      (
        await db.notificationPreference.findUniqueOrThrow({
          where: { userId_category: { userId: uid, category: "messages" } },
        })
      ).emailEnabled,
    ).toBe(false);
  },
);

it("does not replay a failed admitted causal SMTP attempt", async () => {
  const delivery = await causalNotice();
  mail.send.mockRejectedValue(new Error("Synthetic admitted SMTP failure"));
  await deliverNotifications();
  const uncertain = await db.emailDelivery.findUniqueOrThrow({
    where: { id: delivery.id },
  });
  expect(uncertain).toMatchObject({ status: "UNCERTAIN", attempts: 1 });
  expect(uncertain.attemptStartedAt).not.toBeNull();
  expect(uncertain.attemptId).not.toBeNull();
  await db.emailDelivery.update({
    where: { id: delivery.id },
    data: { availableAt: new Date(0), leaseUntil: new Date(0) },
  });
  await deliverNotifications();
  expect(mail.send).toHaveBeenCalledTimes(1);
});

it.each(["PENDING", "SENDING"])(
  "freezes legacy admitted %s rows without another SMTP call",
  async (status) => {
    const delivery = await causalNotice();
    await db.emailDelivery.update({
      where: { id: delivery.id },
      data: {
        status,
        attempts: 1,
        attemptId: "legacy-admitted-attempt",
        attemptStartedAt: new Date(Date.now() - 600_000),
        leaseUntil: new Date(0),
      },
    });
    await deliverNotifications();
    const retained = await db.emailDelivery.findUniqueOrThrow({
      where: { id: delivery.id },
    });
    expect(retained).toMatchObject({
      status: "UNCERTAIN",
      attempts: 1,
      attemptId: "legacy-admitted-attempt",
      leaseUntil: null,
    });
    expect(retained.attemptStartedAt).not.toBeNull();
    expect(mail.send).not.toHaveBeenCalled();
  },
);

it("retains known SMTP acceptance when database completion fails, without sending again", async () => {
  const delivery = await causalNotice();
  await db.$executeRawUnsafe(
    `CREATE FUNCTION test_recovery_finish_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Synthetic completion database failure'; END $$`,
  );
  try {
    await db.$executeRawUnsafe(
      `CREATE TRIGGER test_recovery_finish_failure BEFORE UPDATE ON "EmailDelivery" FOR EACH ROW WHEN (NEW.status='SENT' AND OLD."userId"='email192-synthetic') EXECUTE FUNCTION test_recovery_finish_failure()`,
    );
    await expect(deliverNotifications()).rejects.toThrow(
      "Email completion failed",
    );
  } finally {
    await db.$executeRawUnsafe(
      'DROP TRIGGER IF EXISTS test_recovery_finish_failure ON "EmailDelivery"',
    );
    await db.$executeRawUnsafe("DROP FUNCTION test_recovery_finish_failure()");
  }
  const admitted = await db.emailDelivery.findUniqueOrThrow({
    where: { id: delivery.id },
  });
  expect(admitted).toMatchObject({ status: "SENDING", attempts: 1 });
  expect(admitted.attemptId).not.toBeNull();
  expect(mail.send).toHaveBeenCalledTimes(1);
  await db.emailDelivery.update({
    where: { id: delivery.id },
    data: { leaseUntil: new Date(0) },
  });
  await deliverNotifications();
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: delivery.id } }))
      .status,
  ).toBe("UNCERTAIN");
  expect(mail.send).toHaveBeenCalledTimes(1);
  await finishIdentityNotice(db, delivery.id, admitted.attemptId!, true);
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: delivery.id } }))
      .status,
  ).toBe("SENT");
});

it.each([false, true])(
  "defers leasing, SMTP and delivery status until audit commit (SMTP failure=%s)",
  async (fails) => {
    await db.notification.create({
      data: { userId: uid, title: "Synthetic update", link: "/messages" },
    });
    if (fails) mail.send.mockRejectedValue(new Error("Synthetic SMTP failure"));
    const queue = {
      effects: [] as Array<() => Promise<void>>,
      committed: false,
      onFailure: vi.fn(async () => undefined),
    };
    await afterCommitScope.run(queue, async () => {
      await deliverNotifications();
      expect(mail.send).not.toHaveBeenCalled();
      const pending = await db.emailDelivery.findMany({
        where: { userId: uid },
      });
      expect(pending).toHaveLength(2);
      expect(
        pending.every(
          (row) =>
            row.status === "PENDING" &&
            row.leaseUntil === null &&
            row.attempts === 0,
        ),
      ).toBe(true);
      await flushCommittedEffects();
    });
    expect(mail.send).toHaveBeenCalledTimes(2);
    const delivered = await db.emailDelivery.findMany({
      where: { userId: uid },
    });
    expect(
      delivered.every(
        (row) =>
          row.status === (fails ? "UNCERTAIN" : "SENT") &&
          row.leaseUntil === null &&
          row.attempts === 1,
      ),
    ).toBe(true);
    for (const [message] of mail.send.mock.calls) {
      expect(message.presentation?.unsubscribeUrl).toBeDefined();
      expect(message.text).toContain("Unsubscribe:");
    }
    // An admitted transport failure remains uncertain; it is not an audit failure or permission to retry.
    expect(queue.onFailure).not.toHaveBeenCalled();
  },
);

it("persists distinct notification destinations for all verified recipients and delivers identical HTML/text actions", async () => {
  const paths = [
    "/admin/approvals?request=synthetic#details",
    "/admin/applications#application-synthetic",
  ];
  for (const link of paths)
    await db.notification.create({
      data: {
        userId: uid,
        title: "PRIVATE SENTINEL",
        body: "PRIVATE BODY",
        link,
      },
    });
  const rows = await db.emailDelivery.findMany({ where: { userId: uid } });
  expect(rows).toHaveLength(4);
  for (const path of paths)
    expect(rows.filter((row) => row.destination === path)).toHaveLength(2);
  await deliverNotifications();
  expect(mail.send).toHaveBeenCalledTimes(4);
  for (const [message] of mail.send.mock.calls) {
    expect(message.category).toBe("PROGRAM");
    const url = new URL(message.presentation!.action!.url);
    expect(paths).toContain(url.searchParams.get("callbackUrl"));
    expect(message.text).toContain(url.href);
    const unsubscribe = new URL(message.presentation!.unsubscribeUrl!);
    expect(unsubscribe.pathname).toBe("/unsubscribe");
    expect(
      rows.some(
        (row) =>
          row.id ===
          verifyUnsubscribeToken(unsubscribe.searchParams.get("token")!),
      ),
    ).toBe(true);
    expect(message.text).toContain(`Unsubscribe: ${unsubscribe.href}`);
    expect(message.text).toContain("Asia/Shanghai");
    expect(message.text).not.toContain("didn't make this change");
    const html = renderEmail({ brand: "School", ...message });
    expect(html).not.toContain("PRIVATE SENTINEL");
    expect(html).not.toContain("PRIVATE BODY");
    expect(html).toContain("View program update");
    expect(message.presentation?.body).toContain("Asia/Shanghai");
    // Generic legacy updates keep their maintained program-update line once,
    // without appending an extra generic settings/sign-in footer.
    expect(
      message.presentation?.body?.match(/Open the site to view details/g),
    ).toHaveLength(1);
    expect(message.text.match(/Open the site to view details/g)).toHaveLength(1);
    expect(message.text).not.toContain("Account Settings");
    expect(message.presentation?.body).not.toContain("Account Settings");
    expect(message.presentation?.body).not.toContain(unsubscribe.href);
    // The unsubscribe token belongs in its footer href, never a second raw URL
    // paragraph beside the main action. The complete text alternative keeps it.
    expect(html).not.toContain("Unsubscribe:");
    expect(html.match(/class="footer-unsubscribe accent"/g)).toHaveLength(1);
  }
  expect(
    await db.emailDelivery.count({ where: { userId: uid, status: "SENT" } }),
  ).toBe(4);
});

it("uses safe home fallback for legacy rows, external links and staff role loss", async () => {
  await db.notification.create({
    data: { userId: uid, title: "Program", link: "/admin/applications" },
  });
  await db.user.update({ where: { id: uid }, data: { role: "VIEWER" } });
  // Account-change notices from the role update remain valid; inspect program notices only.
  await db.emailDelivery.updateMany({
    where: { userId: uid, event: "program_update" },
    data: { destination: null },
  });
  await db.notification.create({
    data: { userId: uid, title: "Program", link: "https://evil.example" },
  });
  await db.notification.create({
    data: { userId: uid, title: "Program", link: "/admin/applications" },
  });
  await deliverNotifications(20);
  const messages = mail.send.mock.calls
    .map(([message]) => message)
    .filter((message) => message.subject === "Program Update");
  expect(messages).toHaveLength(6);
  for (const message of messages)
    expect(
      new URL(message.presentation!.action!.url).searchParams.get(
        "callbackUrl",
      ),
    ).toBe("/");
});

it("rolls back notification destinations with the originating transaction", async () => {
  await expect(
    db.$transaction(async (tx) => {
      await tx.notification.create({
        data: { userId: uid, title: "Program", link: "/admin/applications" },
      });
      throw Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(await db.emailDelivery.count({ where: { userId: uid } })).toBe(0);
});

it.each(["head-to-admin", "admin-to-student", "admin-suspended"] as const)(
  "rechecks queued crew and tutor review authority without changing their topic (%s)",
  async (scenario) => {
    await db.user.update({
      where: { id: uid },
      data: {
        role: scenario === "head-to-admin" ? "HEAD" : "ADMIN",
        emailInfo: false,
      },
    });
    // Exercise the explicit topic opt-in while the legacy review switch stays off.
    await db.notificationPreference.create({
      data: { userId: uid, category: "reviews", emailEnabled: true },
    });
    for (const event of [
      "crew_application_pending",
      "tutor_optout_requested",
    ] as const)
      await db.notification.create({
        data: {
          userId: uid,
          event,
          title: "Synthetic review request",
          link:
            event === "crew_application_pending"
              ? "/admin/crew-review#application-synthetic"
              : "/admin/tutor-requests#request-synthetic",
          context: {
            inAppDetail: {
              en: "Morgan's request awaits review.",
              zh: "Morgan 的申请待审核。",
            },
          },
        },
      });
    const queued = await db.emailDelivery.findMany({ where: { userId: uid } });
    expect(queued).toHaveLength(4);
    expect(
      queued.every(
        (row) =>
          row.category === "review" &&
          row.preferenceTopic === "reviews" &&
          row.status === "PENDING",
      ),
    ).toBe(true);

    await db.user.update({
      where: { id: uid },
      data:
        scenario === "admin-suspended"
          ? { suspendedAt: new Date() }
          : { role: scenario === "head-to-admin" ? "ADMIN" : "STUDENT" },
    });
    await deliverNotifications(20);
    const allowed = scenario === "head-to-admin";
    expect(mail.send).toHaveBeenCalledTimes(allowed ? 4 : 0);
    const completed = await db.emailDelivery.findMany({
      where: { id: { in: queued.map((row) => row.id) } },
    });
    expect(completed).toHaveLength(4);
    for (const row of completed)
      expect(row).toMatchObject({
        category: "review",
        preferenceTopic: "reviews",
        status: allowed ? "SENT" : "SKIPPED",
        leaseUntil: null,
      });
    if (allowed) {
      expect(
        new Set(mail.send.mock.calls.map(([message]) => message.messageId)),
      ).toEqual(
        new Set(
          queued.map((row) => `<account-notice-${row.id}@shbs-notifications>`),
        ),
      );
      expect(
        mail.send.mock.calls.every(([message]) =>
          message.text.includes("Morgan's request awaits review."),
        ),
      ).toBe(true);
    }
  },
);

it("releases the lease and retries safely when the public origin is invalid", async () => {
  await db.notification.create({
    data: { userId: uid, title: "Program", link: "/messages" },
  });
  vi.stubEnv("AUTH_URL", "not-a-url");
  try {
    await deliverNotifications();
  } finally {
    vi.unstubAllEnvs();
  }
  expect(mail.send).not.toHaveBeenCalled();
  const rows = await db.emailDelivery.findMany({ where: { userId: uid } });
  expect(rows).toHaveLength(2);
  for (const row of rows)
    expect(row).toMatchObject({
      status: "PENDING",
      leaseUntil: null,
      attempts: 0,
      attemptStartedAt: null,
    });
});

it("reports admitted SMTP uncertainty without presenting it as a retryable transport failure", async () => {
  await db.notification.create({
    data: { userId: uid, title: "Synthetic program update", link: "/messages" },
  });
  mail.send.mockRejectedValue(new Error("Private provider diagnostic"));
  await deliverNotifications();
  const failedAttempt = await getEmailDeliveryStatus(db);
  expect(failedAttempt).toMatchObject({ retrying: 0, failed: 0, uncertain: 2 });
  const uncertain = await db.emailDelivery.findMany({ where: { userId: uid } });
  expect(uncertain).toHaveLength(2);
  expect(
    uncertain.every(
      (row) =>
        row.status === "UNCERTAIN" && row.attemptId && row.attemptStartedAt,
    ),
  ).toBe(true);
  expect(mail.send).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(failedAttempt)).not.toContain(
    "Private provider diagnostic",
  );

  // Changing the due date does not authorize a second admitted send.
  await db.emailDelivery.updateMany({
    where: { userId: uid },
    data: { availableAt: new Date(0) },
  });
  mail.send.mockResolvedValue(undefined);
  await deliverNotifications();
  expect(await getEmailDeliveryStatus(db)).toMatchObject({
    retrying: 0,
    failed: 0,
    uncertain: 2,
  });
  expect(mail.send).toHaveBeenCalledTimes(2);
  const after = await db.emailDelivery.findMany({ where: { userId: uid } });
  for (const row of after) {
    const before = uncertain.find((item) => item.id === row.id)!;
    expect(row).toMatchObject({
      status: "UNCERTAIN",
      attemptId: before.attemptId,
      attemptStartedAt: before.attemptStartedAt,
      attempts: before.attempts,
      completedAt: before.completedAt,
    });
  }
});

it.each(["unchanged", "opted-out", "secondary-removed"])(
  "requeued mail retains Message-ID and respects current recipient eligibility (%s)",
  async (scenario) => {
    await db.notification.create({
      data: {
        userId: uid,
        title: "Synthetic program update",
        link: "/messages",
      },
    });
    // Copy preparation can fail before transport admission and remains safe to
    // retry. An already-admitted SMTP failure is covered by the no-replay cases.
    vi.stubEnv("AUTH_URL", "not-a-url");
    try {
      await deliverNotifications();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(mail.send).not.toHaveBeenCalled();
    const attemptedIds = (
      await db.emailDelivery.findMany({ where: { userId: uid } })
    )
      .map((row) => `<account-notice-${row.id}@shbs-notifications>`)
      .sort();
    expect(attemptedIds).toHaveLength(2);
    await db.emailDelivery.updateMany({
      where: { userId: uid },
      data: { status: "FAILED", attempts: 5 },
    });
    mail.send.mockClear().mockResolvedValue(undefined);
    expect(await resendStuckEmails(db, { id: uid })).toEqual({ queued: 2 });
    // The operator only queues; SMTP remains exclusively the worker's responsibility.
    expect(mail.send).not.toHaveBeenCalled();
    if (scenario === "opted-out") {
      // The notification trigger classifies /messages destinations as private-message mail.
      await db.user.update({
        where: { id: uid },
        data: { emailMessages: false },
      });
    }
    if (scenario === "secondary-removed")
      await db.accountEmail.deleteMany({
        where: { userId: uid, email: "email192-secondary@example.test" },
      });
    await deliverNotifications();
    if (scenario === "opted-out") {
      expect(mail.send).not.toHaveBeenCalled();
      expect(
        await db.emailDelivery.count({
          where: { userId: uid, status: "SKIPPED" },
        }),
      ).toBe(2);
    } else if (scenario === "secondary-removed") {
      expect(mail.send).toHaveBeenCalledTimes(1);
      const message = mail.send.mock.calls[0]![0];
      expect(message.to).toBe("email192@example.test");
      expect(attemptedIds).toContain(message.messageId);
      expect(
        await db.emailDelivery.count({
          where: { userId: uid, status: "SENT" },
        }),
      ).toBe(1);
      expect(
        await db.emailDelivery.count({
          where: { userId: uid, status: "SKIPPED" },
        }),
      ).toBe(1);
    } else {
      expect(
        mail.send.mock.calls.map(([message]) => message.messageId).sort(),
      ).toEqual(attemptedIds);
      expect(
        await db.emailDelivery.count({
          where: { userId: uid, status: "SENT" },
        }),
      ).toBe(2);
    }
  },
);

it.each([false, true])(
  "preserves opt-out for pending copies and truthful evidence for the admitted attempt (failure=%s)",
  async (fails) => {
    await db.notification.create({
      data: { userId: uid, title: "Program", link: "/messages" },
    });
    mail.send.mockImplementation(async (message) => {
      const token = new URL(
        message.presentation!.unsubscribeUrl!,
      ).searchParams.get("token")!;
      expect(await unsubscribeFromEmail(token, "all")).toMatchObject({
        status: "unsubscribed",
      });
      if (fails) throw new Error("synthetic SMTP failure after opt-out");
    });
    await deliverNotifications();
    expect(mail.send).toHaveBeenCalledTimes(1);
    const rows = await db.emailDelivery.findMany({ where: { userId: uid } });
    expect(rows).toHaveLength(2);
    expect(
      rows
        .filter((row) => !row.attemptStartedAt)
        .every((row) => row.status === "SKIPPED"),
    ).toBe(true);
    expect(rows.filter((row) => !!row.attemptStartedAt)).toHaveLength(1);
    expect(rows.find((row) => !!row.attemptStartedAt)?.status).toBe(
      fails ? "UNCERTAIN" : "SENT",
    );
    expect(rows.filter((row) => row.status === "SKIPPED")).toHaveLength(1);
    const admitted = rows.find((row) => row.attemptId !== null);
    expect(admitted).toMatchObject({
      status: fails ? "UNCERTAIN" : "SENT",
      leaseUntil: null,
      attempts: 1,
    });
    expect(rows.every((row) => row.leaseUntil === null)).toBe(true);
  },
);

it("claims security and review mail ahead of older bulk info rows (#1005)", async () => {
  await db.user.update({
    where: { id: uid },
    data: { emailSecondaryRecipients: false, emailReviewRequests: true },
  });
  await db.emailDelivery.createMany({
    data: [
      {
        id: "old-info-1",
        userId: uid,
        recipient: "email192@example.test",
        category: "info",
        event: "program_update",
        status: "PENDING",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        availableAt: new Date(0),
      },
      {
        id: "old-info-2",
        userId: uid,
        recipient: "email192@example.test",
        category: "info",
        event: "program_update",
        status: "PENDING",
        createdAt: new Date("2026-01-01T00:01:00Z"),
        availableAt: new Date(0),
      },
      {
        id: "new-review",
        userId: uid,
        recipient: "email192@example.test",
        category: "review",
        event: "management_review_pending",
        status: "PENDING",
        createdAt: new Date("2026-01-01T00:02:00Z"),
        availableAt: new Date(0),
      },
      {
        id: "new-security",
        userId: uid,
        recipient: "email192@example.test",
        category: "security",
        event: "security_changed",
        status: "PENDING",
        createdAt: new Date("2026-01-01T00:03:00Z"),
        availableAt: new Date(0),
      },
    ],
  });
  expect(await deliverNotifications(2)).toBe(2);
  expect(
    (
      await db.emailDelivery.findMany({
        where: { userId: uid, status: "SENT" },
        select: { id: true },
        orderBy: { id: "asc" },
      })
    ).map((row) => row.id),
  ).toEqual(["new-review", "new-security"]);
  expect(
    await db.emailDelivery.count({
      where: { userId: uid, status: "PENDING" },
    }),
  ).toBe(2);
});

it.each([
  "interview_panel_assigned",
  "interview_scheduled",
  "interview_votes_ready",
] as const)(
  "withholds %s in-app notifications and email deliveries from departed, inactive, revoked, and VIEWER panelists while delivering to active participating panelists and preserving non-interview mail (#1016, #1312)",
  async (event) => {
    const cases = [
      {
        key: "active-panelist",
        role: "TUTOR" as const,
        tutorStatus: "ACTIVE" as const,
        tutorAccessRevoked: false,
        departureReason: null as string | null,
        createDepartureRow: false,
        expectedInterviewDelivery: true,
      },
      {
        key: "returned-panelist",
        role: "ADMIN" as const,
        tutorStatus: "ACTIVE" as const,
        tutorAccessRevoked: false,
        departureReason: null as string | null,
        createDepartureRow: true,
        expectedInterviewDelivery: true,
      },
      {
        key: "graduated-panelist",
        role: "TUTOR" as const,
        tutorStatus: "GRADUATED" as const,
        tutorAccessRevoked: false,
        departureReason: "GRADUATED",
        createDepartureRow: true,
        expectedInterviewDelivery: false,
      },
      {
        key: "transferred-panelist",
        role: "TUTOR" as const,
        tutorStatus: "TRANSFERRED" as const,
        tutorAccessRevoked: false,
        departureReason: "TRANSFERRED",
        createDepartureRow: true,
        expectedInterviewDelivery: false,
      },
      {
        key: "departed-stale-tutor-panelist",
        role: "TUTOR" as const,
        tutorStatus: "ACTIVE" as const,
        tutorAccessRevoked: false,
        departureReason: "GRADUATED",
        createDepartureRow: true,
        expectedInterviewDelivery: false,
      },
      {
        key: "opted-out-panelist",
        role: "TUTOR" as const,
        tutorStatus: "OPTED_OUT" as const,
        tutorAccessRevoked: false,
        departureReason: null as string | null,
        createDepartureRow: false,
        expectedInterviewDelivery: false,
      },
      {
        key: "archived-panelist",
        role: "TUTOR" as const,
        tutorStatus: "ARCHIVED" as const,
        tutorAccessRevoked: false,
        departureReason: null as string | null,
        createDepartureRow: false,
        expectedInterviewDelivery: false,
      },
      {
        key: "revoked-panelist",
        role: "TUTOR" as const,
        tutorStatus: "ACTIVE" as const,
        tutorAccessRevoked: true,
        departureReason: null as string | null,
        createDepartureRow: false,
        expectedInterviewDelivery: false,
      },
      {
        key: "viewer-revoked-panelist",
        role: "VIEWER" as const,
        tutorStatus: "ACTIVE" as const,
        tutorAccessRevoked: true,
        departureReason: null as string | null,
        createDepartureRow: false,
        expectedInterviewDelivery: false,
      },
      {
        key: "viewer-unlinked",
        role: "VIEWER" as const,
        tutorStatus: null,
        tutorAccessRevoked: false,
        departureReason: null as string | null,
        createDepartureRow: false,
        expectedInterviewDelivery: false,
      },
    ];

    const createdUserIds: string[] = [];
    const createdTutorIds: string[] = [];
    try {
      for (const item of cases) {
        const hasTutor = item.tutorStatus !== null;
        const tutorId = hasTutor ? `r4-1312-tutor-${item.key}` : null;
        const userId = `r4-1312-user-${item.key}`;
        const email = `r4-1312-${item.key}@example.test`;
        if (tutorId && item.tutorStatus) {
          createdTutorIds.push(tutorId);
          await db.tutor.create({
            data: {
              id: tutorId,
              englishName: `Synthetic ${item.key}`,
              status: item.tutorStatus,
            },
          });
        }
        createdUserIds.push(userId);
        await db.user.create({
          data: {
            id: userId,
            email,
            role: item.role,
            ...(tutorId ? { tutorId } : {}),
            tutorAccessRevoked: item.tutorAccessRevoked,
            emailVerifiedAt: new Date(),
            emailInfo: true,
            emailSecondaryRecipients: false,
          },
        });
        await db.accountEmail.upsert({
          where: { email },
          update: { verifiedAt: new Date() },
          create: {
            userId,
            email,
            verifiedAt: new Date(),
          },
        });
        if (item.createDepartureRow) {
          await db.schoolDeparture.create({
            data: {
              userId,
              reason: item.departureReason,
              source: "HEAD",
            },
          });
        }
      }

      // Clear any account-change trigger rows created while seeding fixtures.
      await db.emailDelivery.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await db.notification.deleteMany({
        where: { userId: { in: createdUserIds } },
      });

      // 1. In-app fanout via notifyTutors must reach ONLY active participating panelists
      // (and for non-inAppOnly events, the DB trigger must only enqueue EmailDelivery
      // rows for those same active participating panelists).
      await notifyTutors(
        createdTutorIds,
        {
          ...notificationInAppEvent(event, undefined, {
            en: "Applicant Alex interview update.",
            zh: "申请人 Alex 面试更新。",
          }),
          title: "Interview update",
          body: "Applicant Alex",
          link: "/schedule#tutor-interviews",
          ...(event === "interview_votes_ready" ? { inAppOnly: true } : {}),
        },
        db,
      );
      const expectedActiveUserIds = cases
        .filter((item) => item.expectedInterviewDelivery)
        .map((item) => `r4-1312-user-${item.key}`)
        .sort();
      const inAppNotices = await db.notification.findMany({
        where: { userId: { in: createdUserIds }, event },
        select: { userId: true },
        orderBy: { userId: "asc" },
      });
      expect(inAppNotices.map((row) => row.userId)).toEqual(
        expectedActiveUserIds,
      );
      const triggerDeliveries = await db.emailDelivery.findMany({
        where: { userId: { in: createdUserIds }, event },
        select: { userId: true },
        orderBy: { userId: "asc" },
      });
      expect(triggerDeliveries.map((row) => row.userId)).toEqual(
        event === "interview_votes_ready" ? [] : expectedActiveUserIds,
      );
      await db.emailDelivery.deleteMany({
        where: { userId: { in: createdUserIds } },
      });

      // 2. Outbound EmailDelivery rows (e.g. queued before status/departure/role change)
      // must be SKIPPED for every ineligible former panelist while active panelists still
      // receive interview mail and ineligible accounts still receive non-interview mail.
      const interviewDeliveryIds = new Map<string, string>();
      const ordinaryDeliveryIds = new Map<string, string>();
      for (const item of cases) {
        const userId = `r4-1312-user-${item.key}`;
        const recipient = `r4-1312-${item.key}@example.test`;
        const interviewRow = await db.emailDelivery.create({
          data: {
            userId,
            category: "info",
            recipient,
            event,
          },
        });
        const ordinaryRow = await db.emailDelivery.create({
          data: {
            userId,
            category: "info",
            recipient,
            event: "school_departure_updated",
          },
        });
        interviewDeliveryIds.set(item.key, interviewRow.id);
        ordinaryDeliveryIds.set(item.key, ordinaryRow.id);
      }

      await deliverNotifications(50);

      const sentMessageIds = new Set(
        mail.send.mock.calls.map((call) => call[0]?.messageId),
      );
      for (const item of cases) {
        const interviewId = interviewDeliveryIds.get(item.key)!;
        const ordinaryId = ordinaryDeliveryIds.get(item.key)!;
        const interviewRow = await db.emailDelivery.findUniqueOrThrow({
          where: { id: interviewId },
        });
        const ordinaryRow = await db.emailDelivery.findUniqueOrThrow({
          where: { id: ordinaryId },
        });
        expect(interviewRow.status).toBe(
          item.expectedInterviewDelivery ? "SENT" : "SKIPPED",
        );
        expect(
          sentMessageIds.has(`<account-notice-${interviewId}@shbs-notifications>`),
        ).toBe(item.expectedInterviewDelivery);
        expect(ordinaryRow.status).toBe("SENT");
        expect(
          sentMessageIds.has(`<account-notice-${ordinaryId}@shbs-notifications>`),
        ).toBe(true);
      }

      // 3. Real-DB admitIdentityNotice re-verifies role, schoolDeparture, tutorAccessRevoked,
      // and tutor.status inside the admission transaction (closing any TOCTOU window).
      const lease = new Date(Date.now() + 300_000);
      for (const item of cases) {
        const userId = `r4-1312-user-${item.key}`;
        const recipient = `r4-1312-${item.key}@example.test`;
        const leasedRow = await db.emailDelivery.create({
          data: {
            userId,
            category: "info",
            recipient,
            event,
            leaseUntil: lease,
          },
        });
        const attempt = await admitIdentityNotice(db, leasedRow.id, lease, null);
        if (item.expectedInterviewDelivery) {
          expect(attempt).toBeTruthy();
        } else {
          expect(attempt).toBeNull();
          expect(
            (
              await db.emailDelivery.findUniqueOrThrow({
                where: { id: leasedRow.id },
              })
            ).status,
          ).toBe("CANCELLED");
        }
      }
    } finally {
      await db.emailDelivery.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await db.notification.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await db.user.deleteMany({ where: { id: { in: createdUserIds } } });
      await db.tutor.deleteMany({ where: { id: { in: createdTutorIds } } });
    }
  },
);

it("excludes revoked, inactive, departed, suspended, merged, and voided accounts from announcement candidates, in-app fanout, email delivery, and admission while preserving active tutors and active staff/viewers (#1399)", async () => {
  const prefix = "r5-1399";
  type CaseSpec = {
    key: string;
    role: "ADMIN" | "COORDINATOR" | "VIEWER" | "TUTOR" | "STUDENT";
    tutorStatus:
      | "ACTIVE"
      | "PENDING"
      | "OPTED_OUT"
      | "GRADUATED"
      | "TRANSFERRED"
      | "ARCHIVED"
      | null;
    tutorAccessRevoked?: boolean;
    departure?: { reason: string | null; observerRevoked?: boolean };
    suspended?: boolean;
    merged?: boolean;
    voided?: boolean;
    expectedCandidate: boolean;
    expectedPublishLink: "/dashboard" | "/admin/announcements" | null;
    postEnqueueDestination: "/dashboard" | "/admin/announcements";
    expectedPostEnqueueDelivery: boolean;
  };
  const cases: CaseSpec[] = [
    {
      key: "active-tutor",
      role: "TUTOR",
      tutorStatus: "ACTIVE",
      expectedCandidate: true,
      expectedPublishLink: "/dashboard",
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: true,
    },
    {
      key: "returned-tutor",
      role: "TUTOR",
      tutorStatus: "ACTIVE",
      departure: { reason: null },
      expectedCandidate: true,
      expectedPublishLink: "/dashboard",
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: true,
    },
    {
      key: "active-admin-revoked-tutor",
      role: "ADMIN",
      tutorStatus: "ACTIVE",
      tutorAccessRevoked: true,
      expectedCandidate: false,
      expectedPublishLink: "/admin/announcements",
      postEnqueueDestination: "/admin/announcements",
      expectedPostEnqueueDelivery: true,
    },
    {
      key: "active-admin-revoked-tutor-dashboard-row",
      role: "ADMIN",
      tutorStatus: "ACTIVE",
      tutorAccessRevoked: true,
      expectedCandidate: false,
      expectedPublishLink: "/admin/announcements",
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "active-viewer",
      role: "VIEWER",
      tutorStatus: null,
      expectedCandidate: false,
      expectedPublishLink: "/admin/announcements",
      postEnqueueDestination: "/admin/announcements",
      expectedPostEnqueueDelivery: true,
    },
    {
      key: "active-viewer-with-tutor",
      role: "VIEWER",
      tutorStatus: "ACTIVE",
      tutorAccessRevoked: true,
      expectedCandidate: false,
      expectedPublishLink: "/admin/announcements",
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "active-coordinator",
      role: "COORDINATOR",
      tutorStatus: null,
      expectedCandidate: false,
      expectedPublishLink: "/admin/announcements",
      postEnqueueDestination: "/admin/announcements",
      expectedPostEnqueueDelivery: true,
    },
    {
      key: "revoked-tutor",
      role: "TUTOR",
      tutorStatus: "ACTIVE",
      tutorAccessRevoked: true,
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "revoked-student-tutor",
      role: "STUDENT",
      tutorStatus: "ACTIVE",
      tutorAccessRevoked: true,
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "archived-tutor",
      role: "TUTOR",
      tutorStatus: "ARCHIVED",
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "opted-out-tutor",
      role: "TUTOR",
      tutorStatus: "OPTED_OUT",
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "graduated-tutor",
      role: "TUTOR",
      tutorStatus: "GRADUATED",
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "transferred-tutor",
      role: "TUTOR",
      tutorStatus: "TRANSFERRED",
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "pending-tutor",
      role: "TUTOR",
      tutorStatus: "PENDING",
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "departed-tutor-observer-active",
      role: "TUTOR",
      tutorStatus: "ACTIVE",
      departure: { reason: "GRADUATED", observerRevoked: false },
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "departed-tutor-observer-revoked",
      role: "TUTOR",
      tutorStatus: "ACTIVE",
      departure: { reason: "TRANSFERRED", observerRevoked: true },
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "departed-viewer",
      role: "VIEWER",
      tutorStatus: null,
      departure: { reason: "GRADUATED", observerRevoked: false },
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/admin/announcements",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "departed-admin",
      role: "ADMIN",
      tutorStatus: null,
      departure: { reason: "TRANSFERRED", observerRevoked: false },
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/admin/announcements",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "suspended-tutor",
      role: "TUTOR",
      tutorStatus: "ACTIVE",
      suspended: true,
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "suspended-admin",
      role: "ADMIN",
      tutorStatus: null,
      suspended: true,
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/admin/announcements",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "merged-tutor",
      role: "TUTOR",
      tutorStatus: "ACTIVE",
      merged: true,
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "voided-tutor",
      role: "TUTOR",
      tutorStatus: "ACTIVE",
      voided: true,
      expectedCandidate: false,
      expectedPublishLink: null,
      postEnqueueDestination: "/dashboard",
      expectedPostEnqueueDelivery: false,
    },
    {
      key: "demoted-tutor-admin-row",
      role: "TUTOR",
      tutorStatus: "ACTIVE",
      expectedCandidate: true,
      expectedPublishLink: "/dashboard",
      postEnqueueDestination: "/admin/announcements",
      expectedPostEnqueueDelivery: false,
    },
  ];

  const createdUserIds: string[] = [];
  const unlinkedTutorId = `${prefix}-tutor-unlinked-active`;
  const survivorUserId = `${prefix}-user-survivor`;
  try {
    await resetTestDatabase(db);
    await db.programSettings.upsert({
      where: { id: "program" },
      create: { id: "program", emailNotificationsEnabled: true },
      update: {
        emailNotificationsEnabled: true,
        timeZone: "Asia/Shanghai",
        notificationLocks: {},
        sessionResponseWindowHours:
          DEFAULT_PROGRAM_TIMING_SETTINGS.sessionResponseWindowHours,
        meetingExcuseCutoffMinutes:
          DEFAULT_PROGRAM_TIMING_SETTINGS.meetingExcuseCutoffMinutes,
      },
    });
    await db.user.create({
      data: {
        id: uid,
        email: "email192@example.test",
        role: "ADMIN",
        emailVerifiedAt: new Date(),
        emailInfo: true,
        emailMessages: true,
        emailSecondaryRecipients: true,
      },
    });
    await db.user.create({
      data: {
        id: survivorUserId,
        email: `${prefix}-survivor@example.test`,
        role: "STUDENT",
        emailVerifiedAt: new Date(),
      },
    });
    await db.tutor.create({
      data: {
        id: unlinkedTutorId,
        englishName: "Unlinked Active Tutor",
        status: "ACTIVE",
      },
    });
    for (const item of cases) {
      const tutorId = item.tutorStatus ? `${prefix}-tutor-${item.key}` : null;
      const userId = `${prefix}-user-${item.key}`;
      const email = `${prefix}-${item.key}@example.test`;
      if (tutorId && item.tutorStatus) {
        await db.tutor.create({
          data: {
            id: tutorId,
            englishName: `Synthetic ${item.key}`,
            status: item.tutorStatus,
          },
        });
      }
      createdUserIds.push(userId);
      await db.user.create({
        data: {
          id: userId,
          email,
          role: item.role,
          ...(tutorId ? { tutorId } : {}),
          tutorAccessRevoked: item.tutorAccessRevoked ?? false,
          suspendedAt: item.suspended ? new Date() : null,
          mergedIntoId: item.merged ? survivorUserId : null,
          recoveryVoidedAt: item.voided ? new Date() : null,
          emailVerifiedAt: new Date(),
          emailInfo: true,
          emailSecondaryRecipients: false,
        },
      });
      await db.accountEmail.upsert({
        where: { email },
        update: { verifiedAt: new Date() },
        create: { userId, email, verifiedAt: new Date() },
      });
      if (item.departure) {
        await db.schoolDeparture.create({
          data: {
            userId,
            reason: item.departure.reason,
            observerRevoked: item.departure.observerRevoked ?? false,
            source: "HEAD",
          },
        });
      }
    }

    await db.emailDelivery.deleteMany();
    await db.notification.deleteMany({
      where: { userId: { in: createdUserIds } },
    });

    // 1. announcementCandidates returns ONLY eligible ACTIVE tutors (unlinked or live participating).
    const candidates = await announcementCandidates(db);
    const candidateIds = candidates
      .map((candidate) => candidate.id)
      .filter((id) => id.startsWith(prefix))
      .sort();
    const expectedCandidateIds = [
      unlinkedTutorId,
      ...cases
        .filter((item) => item.expectedCandidate && item.tutorStatus)
        .map((item) => `${prefix}-tutor-${item.key}`),
    ].sort();
    expect(candidateIds).toEqual(expectedCandidateIds);

    // 2. admin.createAnnouncement persists only eligible tutor recipients and sends in-app +
    // trigger-enqueued email deliveries ONLY to live non-departed eligible recipients with exact links.
    const actor = await db.user.findUniqueOrThrow({
      where: { id: uid },
      select: { historyAccessRevision: true },
    });
    const actorSession: Session = {
      user: { id: uid, name: "Publisher" },
      role: "ADMIN",
      tutorId: null,
      historyAccessRevision: actor.historyAccessRevision,
      expires: "2099-01-01",
    };
    const caller = createCaller({
      db,
      session: actorSession,
      headers: new Headers(),
    });
    const announcement = await caller.admin.createAnnouncement({
      title: "Private Staff & Tutor Update",
      body: "Confidential announcement body",
    });
    expect(
      announcement.recipientTutorIds
        .filter((id) => id.startsWith(prefix))
        .sort(),
    ).toEqual(expectedCandidateIds);

    const publishedNotifications = await db.notification.findMany({
      where: {
        userId: { in: createdUserIds },
        event: "announcement_published",
      },
      select: { userId: true, link: true },
      orderBy: { userId: "asc" },
    });
    const expectedNotifications = cases
      .filter((item) => item.expectedPublishLink !== null)
      .map((item) => ({
        userId: `${prefix}-user-${item.key}`,
        link: item.expectedPublishLink,
      }))
      .sort((a, b) => a.userId.localeCompare(b.userId));
    expect(publishedNotifications).toEqual(expectedNotifications);

    const queuedTriggerDeliveries = await db.emailDelivery.findMany({
      where: {
        userId: { in: createdUserIds },
        event: "announcement_published",
      },
      select: { id: true, userId: true, destination: true },
      orderBy: { userId: "asc" },
    });
    expect(
      queuedTriggerDeliveries.map((row) => ({
        userId: row.userId,
        link: row.destination,
      })),
    ).toEqual(expectedNotifications);

    mail.send.mockClear();
    await deliverNotifications(100);
    const deliveredStatuses = await db.emailDelivery.findMany({
      where: { id: { in: queuedTriggerDeliveries.map((row) => row.id) } },
      select: { userId: true, status: true },
      orderBy: { userId: "asc" },
    });
    expect(deliveredStatuses).toEqual(
      expectedNotifications.map((row) => ({
        userId: row.userId,
        status: "SENT",
      })),
    );
    const publishedSentIds = new Set(
      mail.send.mock.calls.map((call) => call[0]?.messageId),
    );
    for (const row of queuedTriggerDeliveries) {
      expect(
        publishedSentIds.has(`<account-notice-${row.id}@shbs-notifications>`),
      ).toBe(true);
    }
    expect(
      mail.send.mock.calls.filter(([msg]) =>
        msg.to.startsWith(`${prefix}-`),
      ),
    ).toHaveLength(expectedNotifications.length);

    await db.emailDelivery.deleteMany();
    mail.send.mockClear();

    // 3. Post-enqueue revocation/deactivation/departure/suspension/merge/void/demotion:
    // deliverNotifications must mark ineligible announcement_published rows SKIPPED cleanly
    // while sending eligible tutor and staff/viewer announcement emails.
    const announcementDeliveryIds = new Map<string, string>();
    for (const item of cases) {
      const userId = `${prefix}-user-${item.key}`;
      const recipient = `${prefix}-${item.key}@example.test`;
      const row = await db.emailDelivery.create({
        data: {
          userId,
          category: "info",
          preferenceTopic: "announcements",
          recipient,
          event: "announcement_published",
          destination: item.postEnqueueDestination,
          context: {
            emailDetail: {
              en: "Announcement “Post-enqueue check” was published. Open it to read the announcement.",
              zh: "公告《Post-enqueue check》已发布。请打开查看。",
            },
          },
        },
      });
      announcementDeliveryIds.set(item.key, row.id);
    }

    await deliverNotifications(100);

    const sentMessageIds = new Set(
      mail.send.mock.calls.map((call) => call[0]?.messageId),
    );
    for (const item of cases) {
      const deliveryId = announcementDeliveryIds.get(item.key)!;
      const row = await db.emailDelivery.findUniqueOrThrow({
        where: { id: deliveryId },
      });
      expect(row.status).toBe(
        item.expectedPostEnqueueDelivery ? "SENT" : "SKIPPED",
      );
      expect(row.leaseUntil).toBeNull();
      expect(
        sentMessageIds.has(`<account-notice-${deliveryId}@shbs-notifications>`),
      ).toBe(item.expectedPostEnqueueDelivery);
    }

    // 4. Real-DB admitIdentityNotice closes TOCTOU windows inside the admission transaction.
    const lease = new Date(Date.now() + 300_000);
    for (const item of cases) {
      const userId = `${prefix}-user-${item.key}`;
      const recipient = `${prefix}-${item.key}@example.test`;
      const leasedRow = await db.emailDelivery.create({
        data: {
          userId,
          category: "info",
          preferenceTopic: "announcements",
          recipient,
          event: "announcement_published",
          destination: item.postEnqueueDestination,
          leaseUntil: lease,
        },
      });
      const attempt = await admitIdentityNotice(db, leasedRow.id, lease, null);
      if (item.expectedPostEnqueueDelivery) {
        expect(attempt).toBeTruthy();
      } else {
        expect(attempt).toBeNull();
        expect(
          (
            await db.emailDelivery.findUniqueOrThrow({
              where: { id: leasedRow.id },
            })
          ).status,
        ).toBe("CANCELLED");
      }
    }
  } finally {
    await resetTestDatabase(db);
  }
}, 20_000);

it.each(["en", "zh"] as const)(
  "flows configured ProgramTimingSettings into %s weekly schedule email delivery (#1349)",
  async (locale) => {
    const suffix = randomUUID();
    const tutorId = `r5-1349-tutor-${suffix}`;
    const tuteeId = `r5-1349-tutee-${suffix}`;
    const tutorUserId = `r5-1349-user-${suffix}`;
    const tutorEmail = `r5-1349-${suffix}@example.test`;
    const sendDate = "2096-10-28";
    const weekStartDate = "2096-10-29";
    const weekEndDate = "2096-11-04";
    const scheduledAt = new Date(Date.now() - 5 * 60_000);

    const priorMeetingsFeature = await db.programFeature.findUnique({
      where: { key: "MEETINGS" },
    });
    let termId: string | null = null;
    let pairingId: string | null = null;
    let meetingId: string | null = null;

    try {
      await db.programFeature.upsert({
        where: { key: "MEETINGS" },
        create: { key: "MEETINGS", enabled: true },
        update: { enabled: true },
      });
      await db.programSettings.update({
        where: { id: "program" },
        data: {
          emailNotificationsEnabled: true,
          timeZone: "Asia/Shanghai",
          sessionResponseWindowHours: 12,
          meetingExcuseCutoffMinutes: 30,
        },
      });

      await db.tutor.create({
        data: {
          id: tutorId,
          englishName: "Synthetic Weekly Tutor",
          status: "ACTIVE",
        },
      });
      await db.tutee.create({
        data: {
          id: tuteeId,
          englishName: "Synthetic Weekly Tutee",
          status: "ACTIVE",
        },
      });
      await db.user.create({
        data: {
          id: tutorUserId,
          email: tutorEmail,
          role: "TUTOR",
          tutorId,
          emailLocale: locale,
          emailVerifiedAt: new Date(),
          emailEventReminders: true,
          emailSecondaryRecipients: false,
        },
      });
      await db.accountEmail.upsert({
        where: { email: tutorEmail },
        update: { verifiedAt: new Date() },
        create: {
          userId: tutorUserId,
          email: tutorEmail,
          verifiedAt: new Date(),
        },
      });

      const term = await db.term.create({
        data: {
          schoolYear: `r5-1349-${suffix}`,
          quarter: "Q1",
          name: `R5 1349 ${suffix}`,
          active: true,
          startDate: new Date("2096-10-01T00:00:00.000Z"),
          endDate: new Date("2096-12-31T00:00:00.000Z"),
        },
      });
      termId = term.id;

      const pairing = await db.pairing.create({
        data: {
          tutorId,
          termId: term.id,
          subject: "Mathematics",
          scheduleConfirmed: true,
          dayOfWeek: 1,
          startMin: 930,
          endMin: 975,
          tutees: { create: { tuteeId } },
        },
      });
      pairingId = pairing.id;

      const meeting = await db.tutorMeeting.create({
        data: {
          title: "Weekly Tutor Sync",
          date: new Date("2096-10-30T04:15:00.000Z"),
          termId: term.id,
        },
      });
      meetingId = meeting.id;

      // Clear any trigger-queued deliveries created while seeding the user.
      await db.emailDelivery.deleteMany({ where: { userId: tutorUserId } });

      const delivery = await db.emailDelivery.create({
        data: {
          userId: tutorUserId,
          category: WEEKLY_SCHEDULE_CATEGORY,
          event: WEEKLY_SCHEDULE_EVENT,
          recipient: tutorEmail,
          destination: "/schedule#sessions",
          reminderKey: weeklyScheduleReminderKey(
            weekStartDate,
            tutorUserId,
            tutorEmail,
          ),
          context: {
            kind: "weekly_schedule",
            sendDate,
            weekStartDate,
            weekEndDate,
            scheduledAt: scheduledAt.toISOString(),
            timeZone: "Asia/Shanghai",
            roleScope: "tutor",
            items: [
              {
                id: `pairing:single:${pairing.id}:${weekStartDate}:tutor`,
                kind: "tutoring",
                role: "tutor",
                date: weekStartDate,
                startsAt: "2096-10-29T07:30:00.000Z",
                endsAt: "2096-10-29T08:15:00.000Z",
                title: "Mathematics",
                partnerLabel: "Synthetic Weekly Tutee",
                location: null,
                tag: null,
              },
            ],
            truncatedCount: 0,
            calendarNotices: [],
            pendingRescheduleCount: 0,
            fingerprint: "a".repeat(64),
          },
        },
      });

      const processed = await deliverNotifications(10);
      expect(processed).toBe(1);
      expect(mail.send).toHaveBeenCalledTimes(1);

      const message = mail.send.mock.calls[0]?.[0];
      expect(message).toBeDefined();
      expect(message?.messageId).toBe(
        `<weekly-schedule-${delivery.id}@shbs-notifications>`,
      );
      const html = renderEmail({ brand: "School", ...message! });

      for (const content of [message!.text, html]) {
        if (locale === "en") {
          expect(content).toContain("12 hours to reply.");
          expect(content).toContain("at least 30 minutes before it starts.");
        } else {
          expect(content).toContain("12 小时回复时间。");
          expect(content).toContain("至少 30 分钟在日程页面提交请假。");
        }
        expect(content).not.toContain("24 hours");
        expect(content).not.toContain("24 小时");
        expect(content).not.toContain("45 minutes");
        expect(content).not.toContain("45 分钟");
      }

      const finalRow = await db.emailDelivery.findUniqueOrThrow({
        where: { id: delivery.id },
      });
      expect(finalRow.status).toBe("SENT");
    } finally {
      await db.emailDelivery.deleteMany({ where: { userId: tutorUserId } });
      await db.notification.deleteMany({ where: { userId: tutorUserId } });
      if (meetingId) {
        await db.tutorMeeting.deleteMany({ where: { id: meetingId } });
      }
      if (pairingId) {
        await db.pairing.deleteMany({ where: { id: pairingId } });
      }
      await db.user.deleteMany({ where: { id: tutorUserId } });
      await db.tutee.deleteMany({ where: { id: tuteeId } });
      await db.tutor.deleteMany({ where: { id: tutorId } });
      if (termId) {
        await db.term.deleteMany({ where: { id: termId } });
      }
      if (priorMeetingsFeature) {
        await db.programFeature.upsert({
          where: { key: "MEETINGS" },
          create: {
            key: "MEETINGS",
            enabled: priorMeetingsFeature.enabled,
            pendingEnabled: priorMeetingsFeature.pendingEnabled,
          },
          update: {
            enabled: priorMeetingsFeature.enabled,
            pendingEnabled: priorMeetingsFeature.pendingEnabled,
          },
        });
      } else {
        await db.programFeature.deleteMany({ where: { key: "MEETINGS" } });
      }
      await db.programSettings.update({
        where: { id: "program" },
        data: {
          sessionResponseWindowHours:
            DEFAULT_PROGRAM_TIMING_SETTINGS.sessionResponseWindowHours,
          meetingExcuseCutoffMinutes:
            DEFAULT_PROGRAM_TIMING_SETTINGS.meetingExcuseCutoffMinutes,
        },
      });
    }
  },
);
