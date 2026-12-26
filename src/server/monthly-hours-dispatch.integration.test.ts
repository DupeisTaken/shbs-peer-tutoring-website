import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { EmailMessage } from "~/server/email/sender";
import type * as DatabaseModule from "~/server/db";
import type {
  MonthlyHoursSchedule,
  ProgramSettings,
} from "../../generated/prisma";

const fixture = vi.hoisted(() => ({
  prefix: "monthly-hours-dispatch-",
  actorId: "monthly-hours-dispatch-admin",
  recipientId: "monthly-hours-dispatch-recipient",
  month: "2013-09",
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
}));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: fixture.send },
  isEmailDeliveryAvailable: () => true,
  isEmailConfigured: () => false,
  verifyEmailTransport: vi.fn(async () => false),
}));
vi.mock("~/server/db", async (importOriginal) => {
  const original = await importOriginal<typeof DatabaseModule>();
  const database = new Proxy(original.db, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (key === "$queryRaw") {
        return (query: TemplateStringsArray, ...parameters: unknown[]) => {
          // Run the production lease query, restricted only to these synthetic
          // accounts. Other integration suites' queue rows are never claimed,
          // postponed or delivered by this test's mocked transport.
          let scoped = query;
          const fragments: readonly string[] = query;
          if (
            Array.isArray(query) &&
            fragments
              .join("")
              .includes(
                'WITH candidates AS MATERIALIZED (SELECT id FROM "EmailDelivery" WHERE',
              )
          ) {
            const parts = [...fragments];
            parts[0] = parts[0]!.replace(
              'FROM "EmailDelivery" WHERE',
              `FROM "EmailDelivery" WHERE "userId" LIKE '${fixture.prefix}%' AND`,
            );
            Object.defineProperty(parts, "raw", { value: parts });
            scoped = parts as unknown as TemplateStringsArray;
          }
          return Reflect.apply(
            value as (...args: unknown[]) => unknown,
            target,
            [scoped, ...parameters],
          ) as Promise<unknown>;
        };
      }
      return typeof value === "function"
        ? (value.bind(target) as unknown)
        : value;
    },
  });
  return { ...original, db: database };
});

import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { deliverNotifications } from "~/server/email/notification-delivery";
import { createUnsubscribeToken } from "~/server/email/unsubscribe-token";
import {
  getUnsubscribeStatus,
  optionalEmailCategory,
  unsubscribeFromEmail,
} from "~/server/email/unsubscribe";
import { getMonthlyHoursReport, monthlyHoursCategory } from "./monthly-hours";

assertIsolatedTestDatabase(process.env.DATABASE_URL);
let savedSchedule: MonthlyHoursSchedule | null;
let savedSettings: ProgramSettings | null;
let savedFeature: { enabled: boolean; pendingEnabled: boolean | null } | null;
const mailbox = (id: string) => `${id}@example.test`;

async function removeOwnedReports() {
  const reports = await db.monthlyHoursReport.findMany({
    where: { generatedById: fixture.actorId },
    select: { id: true },
  });
  const ids = reports.map((report) => report.id);
  await db.emailDelivery.deleteMany({
    where: {
      OR: [
        { monthlyHoursReportId: { in: ids } },
        { userId: { in: [fixture.actorId, fixture.recipientId] } },
      ],
    },
  });
  await db.auditLog.deleteMany({
    where: {
      OR: [
        { userId: { in: [fixture.actorId, fixture.recipientId] } },
        { entity: "MonthlyHoursReport", entityId: { in: ids } },
      ],
    },
  });
  await db.monthlyHoursReport.deleteMany({ where: { id: { in: ids } } });
}

beforeAll(async () => {
  savedSchedule = await db.monthlyHoursSchedule.findUnique({
    where: { id: "program" },
  });
  savedSettings = await db.programSettings.findUnique({
    where: { id: "program" },
  });
  savedFeature = await db.programFeature.findUnique({
    where: { key: "SERVICE_HOURS" },
    select: { enabled: true, pendingEnabled: true },
  });
  vi.stubEnv("AUTH_URL", "https://reports.example.test");
  vi.stubEnv("AUTH_SECRET", "synthetic-monthly-dispatch-test-secret");
  await db.user.createMany({
    data: [fixture.actorId, fixture.recipientId].map((id) => ({
      id,
      name: "Synthetic report staff",
      email: mailbox(id),
      role: "ADMIN" as const,
      emailVerifiedAt: new Date(),
      emailInfo: true,
    })),
  });
});

beforeEach(async () => {
  await removeOwnedReports();
  fixture.send.mockReset().mockResolvedValue(undefined);
  await db.programSettings.upsert({
    where: { id: "program" },
    create: { id: "program", emailNotificationsEnabled: true },
    update: { emailNotificationsEnabled: true },
  });
  await db.programFeature.upsert({
    where: { key: "SERVICE_HOURS" },
    create: { key: "SERVICE_HOURS", enabled: true },
    update: { enabled: true },
  });
  await db.user.updateMany({
    where: { id: { in: [fixture.actorId, fixture.recipientId] } },
    data: { emailInfo: true },
  });
  await db.monthlyHoursSchedule.upsert({
    where: { id: "program" },
    create: {
      id: "program",
      enabled: true,
      recipientUserIds: [fixture.actorId, fixture.recipientId],
      dayOfMonth: 3,
      localTime: "09:00",
      timeZone: "Asia/Shanghai",
      version: 1,
    },
    update: {
      enabled: true,
      recipientUserIds: [fixture.actorId, fixture.recipientId],
      dayOfMonth: 3,
      localTime: "09:00",
      timeZone: "Asia/Shanghai",
      version: 1,
      firstReportMonth: null,
      nextReportMonth: null,
      nextDueAt: null,
      lastGenerationError: null,
    },
  });
});

afterAll(async () => {
  await removeOwnedReports();
  await db.user.deleteMany({
    where: { id: { in: [fixture.actorId, fixture.recipientId] } },
  });
  if (savedSchedule)
    await db.monthlyHoursSchedule.update({
      where: { id: "program" },
      data: savedSchedule,
    });
  else await db.monthlyHoursSchedule.delete({ where: { id: "program" } });
  if (savedSettings)
    await db.programSettings.update({
      where: { id: "program" },
      data: {
        emailNotificationsEnabled: savedSettings.emailNotificationsEnabled,
      },
    });
  else await db.programSettings.delete({ where: { id: "program" } });
  if (savedFeature)
    await db.programFeature.update({
      where: { key: "SERVICE_HOURS" },
      data: savedFeature,
    });
  else await db.programFeature.delete({ where: { key: "SERVICE_HOURS" } });
  vi.unstubAllEnvs();
});

async function seedLegacyReport() {
  const reportId = `${fixture.prefix}report-${randomUUID()}`;
  const recipients = [fixture.actorId, fixture.recipientId].map((userId) => ({
    userId,
    name: "Synthetic report staff",
    role: "ADMIN",
    email: mailbox(userId),
    status: "QUEUED" as const,
    reason: null,
  }));
  await db.monthlyHoursReport.create({
    data: {
      id: reportId,
      scheduleId: "program",
      month: fixture.month,
      revision: 1,
      configVersion: 1,
      timeZone: "Asia/Shanghai",
      contentHash: "a".repeat(64),
      generationKey: `${fixture.prefix}gen-${randomUUID()}`,
      generationHash: "b".repeat(64),
      generatedById: fixture.actorId,
      intendedRecipients: recipients,
      snapshot: {
        schemaVersion: 1,
        month: fixture.month,
        rows: [
          {
            tutorId: `${fixture.prefix}tutor`,
            englishName: "Synthetic <Tutor>",
            active: false,
            sessions: 0,
            adjustmentCount: 1,
            earned: 0,
            extras: 0.75,
            punishments: 0,
            total: 0.75,
          },
        ],
        totals: {
          tutors: 1,
          sessions: 0,
          earned: 0,
          extras: 0.75,
          punishments: 0,
          total: 0.75,
        },
      },
    },
  });
  await db.emailDelivery.createMany({
    data: recipients.map((recipient) => ({
      monthlyHoursReportId: reportId,
      userId: recipient.userId,
      category: monthlyHoursCategory,
      event: "monthly_hours_report",
      recipient: recipient.email,
      status: "PENDING",
      destination: `/admin/service-hours/reports/${reportId}`,
    })),
  });
  return { reportId };
}

it("retires queued overview mail without SMTP even when the old schedule is enabled", async () => {
  const generated = await seedLegacyReport();
  const before = await getMonthlyHoursReport(db, generated.reportId);
  expect(fixture.send).not.toHaveBeenCalled();
  await deliverNotifications();
  expect(fixture.send).not.toHaveBeenCalled();
  const receipts = await db.emailDelivery.findMany({
    where: { monthlyHoursReportId: generated.reportId },
    orderBy: { id: "asc" },
  });
  expect(receipts).toHaveLength(2);
  for (const row of receipts) {
    expect(row).toMatchObject({
      status: "SKIPPED",
      lastError: "WORKFLOW_REPLACED",
      attempts: 0,
      attemptId: null,
      leaseUntil: null,
    });
  }
  const report = await getMonthlyHoursReport(db, generated.reportId);
  expect(report.deliveryCounts.skipped).toBe(2);
  expect(report.rows).toEqual(before.rows);
  await deliverNotifications();
  expect(fixture.send).not.toHaveBeenCalled();
  expect(
    await db.emailDelivery.findMany({
      where: { monthlyHoursReportId: generated.reportId },
      orderBy: { id: "asc" },
    }),
  ).toEqual(receipts);
});

it("retires a stale queued retry without replacing sent evidence or saved report content", async () => {
  const generated = await seedLegacyReport();
  const saved = await getMonthlyHoursReport(db, generated.reportId);
  const historical = await db.emailDelivery.findFirstOrThrow({
    where: {
      monthlyHoursReportId: generated.reportId,
      userId: fixture.actorId,
    },
  });
  const sent = await db.emailDelivery.update({
    where: { id: historical.id },
    data: {
      status: "SENT",
      attempts: 1,
      completedAt: new Date("2013-10-03T01:00:00Z"),
    },
  });
  await db.emailDelivery.updateMany({
    where: {
      monthlyHoursReportId: generated.reportId,
      userId: fixture.recipientId,
    },
    data: { status: "PENDING", attempts: 1, availableAt: new Date(0) },
  });
  await deliverNotifications();
  expect(fixture.send).not.toHaveBeenCalled();
  expect(
    await db.emailDelivery.findUniqueOrThrow({ where: { id: historical.id } }),
  ).toEqual(sent);
  const complete = await getMonthlyHoursReport(db, generated.reportId);
  expect(complete.deliveryCounts.sent).toBe(1);
  expect(complete.deliveryCounts.skipped).toBe(1);
  expect(complete.totals.extras).toBe(0.75);
  expect(complete.rows).toEqual(saved.rows);
});

it("the existing unsubscribe capability cancels monthly information mail before dispatcher admission", async () => {
  const generated = await seedLegacyReport();
  const row = await db.emailDelivery.findFirstOrThrow({
    where: {
      monthlyHoursReportId: generated.reportId,
      userId: fixture.recipientId,
    },
  });
  const token = createUnsubscribeToken(row.id);
  expect(optionalEmailCategory("monthly_hours")).toBe("info");
  expect(await getUnsubscribeStatus(token)).toMatchObject({
    status: "ready",
    category: "info",
  });
  expect(await unsubscribeFromEmail(token, "category")).toMatchObject({
    status: "unsubscribed",
    category: "info",
  });
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: row.id } }))
      .status,
  ).toBe("SKIPPED");
  await deliverNotifications();
  expect(fixture.send).not.toHaveBeenCalled();
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: fixture.recipientId } }))
      .email,
  ).toBe(mailbox(fixture.recipientId));
});
