import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import {
  getMonthlyHoursReport,
  monthlyHoursCategory,
  monthlyHoursCsv,
  type MonthlyHoursSnapshot,
} from "./monthly-hours";
import { admitMonthlyHoursDelivery } from "./monthly-hours-delivery";
import type {
  MonthlyHoursSchedule,
  ProgramSettings,
} from "../../generated/prisma";

const transport = vi.hoisted(() => ({ available: true }));
vi.mock("~/server/email/sender", () => ({
  isEmailDeliveryAvailable: () => transport.available,
}));

assertIsolatedTestDatabase(process.env.DATABASE_URL);
const prefix = "monthly-hours-domain-";
const actorId = `${prefix}admin`;
const recipientId = `${prefix}recipient`;
const month = "2014-09";
let previousSchedule: MonthlyHoursSchedule | null;
let previousSettings: ProgramSettings | null;
let previousFeature: {
  enabled: boolean;
  pendingEnabled: boolean | null;
} | null;
const preservedReports = new Set<string>();

async function cleanReports() {
  const candidates = await db.monthlyHoursReport.findMany({
    where: { month: { startsWith: "2014-" } },
    select: { id: true },
  });
  const reports = candidates.filter((row) => !preservedReports.has(row.id));
  await db.emailDelivery.deleteMany({
    where: { monthlyHoursReportId: { in: reports.map((row) => row.id) } },
  });
  await db.auditLog.deleteMany({
    where: {
      entity: "MonthlyHoursReport",
      entityId: { in: reports.map((row) => row.id) },
    },
  });
  await db.monthlyHoursReport.deleteMany({
    where: { id: { in: reports.map((row) => row.id) } },
  });
}

beforeAll(async () => {
  for (const report of await db.monthlyHoursReport.findMany({
    where: { month: { startsWith: "2014-" } },
    select: { id: true },
  }))
    preservedReports.add(report.id);
  previousSchedule = await db.monthlyHoursSchedule.findUnique({
    where: { id: "program" },
  });
  previousSettings = await db.programSettings.findUnique({
    where: { id: "program" },
  });
  previousFeature = await db.programFeature.findUnique({
    where: { key: "SERVICE_HOURS" },
    select: { enabled: true, pendingEnabled: true },
  });
  vi.stubEnv("AUTH_URL", "https://monthly.example.test");
  await db.user.createMany({
    data: [actorId, recipientId].map((id) => ({
      id,
      role: "ADMIN" as const,
      name: "Synthetic staff",
      email: `${id}@example.test`,
      emailVerifiedAt: new Date(),
      emailInfo: true,
    })),
  });
});

beforeEach(async () => {
  transport.available = true;
  await cleanReports();
  await db.monthlyHoursSchedule.upsert({
    where: { id: "program" },
    create: {
      id: "program",
      enabled: true,
      version: 1,
      recipientUserIds: [actorId, recipientId],
    },
    update: {
      enabled: true,
      version: 1,
      recipientUserIds: [actorId, recipientId],
      firstReportMonth: null,
      nextReportMonth: null,
      nextDueAt: null,
      lastGenerationError: null,
    },
  });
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
    where: { id: { in: [actorId, recipientId] } },
    data: {
      role: "ADMIN",
      emailInfo: true,
      suspendedAt: null,
      mergedIntoId: null,
    },
  });
  await db.accountEmail.updateMany({
    where: { userId: { in: [actorId, recipientId] } },
    data: { verifiedAt: new Date() },
  });
});

afterAll(async () => {
  try {
    await cleanReports();
    await db.auditLog.deleteMany({
      where: { userId: { in: [actorId, recipientId] } },
    });
    await db.user.deleteMany({ where: { id: { in: [actorId, recipientId] } } });
    if (previousSchedule)
      await db.monthlyHoursSchedule.update({
        where: { id: "program" },
        data: previousSchedule,
      });
    else await db.monthlyHoursSchedule.deleteMany({ where: { id: "program" } });
    if (previousSettings)
      await db.programSettings.update({
        where: { id: "program" },
        data: {
          emailNotificationsEnabled: previousSettings.emailNotificationsEnabled,
        },
      });
    else await db.programSettings.deleteMany({ where: { id: "program" } });
    if (previousFeature)
      await db.programFeature.update({
        where: { key: "SERVICE_HOURS" },
        data: previousFeature,
      });
    else await db.programFeature.deleteMany({ where: { key: "SERVICE_HOURS" } });
  } finally {
    vi.unstubAllEnvs();
    await db.$disconnect();
  }
});

const defaultSnapshot = (targetMonth = month): MonthlyHoursSnapshot => ({
  schemaVersion: 1,
  month: targetMonth,
  rows: [
    {
      tutorId: `${prefix}zero`,
      englishName: "=SUM(1,2)",
      active: false,
      sessions: 1,
      adjustmentCount: 0,
      earned: 0,
      extras: 0,
      punishments: 0,
      total: 0,
    },
    {
      tutorId: `${prefix}active`,
      englishName: "Duplicate synthetic name",
      active: true,
      sessions: 0,
      adjustmentCount: 1,
      earned: 0,
      extras: 1 / 60,
      punishments: 0,
      total: 1 / 60,
    },
    {
      tutorId: `${prefix}inactive`,
      englishName: "Duplicate synthetic name",
      active: false,
      sessions: 0,
      adjustmentCount: 1,
      earned: 0,
      extras: 0,
      punishments: 0.25,
      total: -0.25,
    },
  ],
  totals: {
    tutors: 3,
    sessions: 1,
    earned: 0,
    extras: 1 / 60,
    punishments: 0.25,
    total: 1 / 60 - 0.25,
  },
});

async function seedReport({
  targetMonth = month,
  revision = 1,
  snapshot = defaultSnapshot(targetMonth),
  withDeliveries = true,
}: {
  targetMonth?: string;
  revision?: number;
  snapshot?: MonthlyHoursSnapshot;
  withDeliveries?: boolean;
} = {}) {
  const id = `${prefix}report-${randomUUID()}`;
  const recipients = [actorId, recipientId].map((userId) => ({
    userId,
    name: "Synthetic staff",
    role: "ADMIN",
    email: `${userId}@example.test`,
    status: "QUEUED" as const,
    reason: null,
  }));
  const report = await db.monthlyHoursReport.create({
    data: {
      id,
      scheduleId: "program",
      month: targetMonth,
      revision,
      configVersion: 1,
      timeZone: "Asia/Shanghai",
      contentHash: "a".repeat(64),
      generationKey: `${prefix}gen-${randomUUID()}`,
      generationHash: "b".repeat(64),
      generatedById: actorId,
      intendedRecipients: recipients,
      snapshot,
    },
  });
  if (withDeliveries) {
    await db.emailDelivery.createMany({
      data: recipients.map((recipient) => ({
        monthlyHoursReportId: report.id,
        userId: recipient.userId,
        category: monthlyHoursCategory,
        event: "monthly_hours_report",
        recipient: recipient.email,
        status: "PENDING",
        destination: `/admin/service-hours/reports/${report.id}`,
      })),
    });
  }
  return report;
}

async function claim(id: string) {
  const candidate = await db.emailDelivery.findUniqueOrThrow({ where: { id } });
  if (!["PENDING", "SENDING"].includes(candidate.status)) return null;
  const leaseUntil = new Date(Date.now() + 300_000);
  const row = await db.emailDelivery.update({
    where: { id },
    data: { leaseUntil },
  });
  return admitMonthlyHoursDelivery(db, id, leaseUntil, row.attemptId);
}

it("reads saved historical snapshots preserving zero-credit, inactive and duplicate-name rows and escapes CSV formulas", async () => {
  const seeded = await seedReport();
  const report = await getMonthlyHoursReport(db, seeded.id);
  expect(report.rows.map((row) => row.tutorId)).toEqual(
    expect.arrayContaining([
      `${prefix}active`,
      `${prefix}inactive`,
      `${prefix}zero`,
    ]),
  );
  expect(
    report.rows.filter((row) => row.englishName === "Duplicate synthetic name"),
  ).toHaveLength(2);
  expect(report.totals.total).toBeCloseTo(1 / 60 - 0.25);
  expect(
    report.rows.find((row) => row.tutorId === `${prefix}zero`)?.sessions,
  ).toBe(1);
  const csv = await monthlyHoursCsv(db, report.id);
  expect(csv.content).toContain("'=SUM(1,2)");
  expect(csv.content).toContain("\uFEFF");
});

it.each([
  "role",
  "mailbox",
  "consent",
  "suspended",
  "schedule",
  "feature",
  "global",
])("drains queued legacy delivery without SMTP admission after %s revocation", async (change) => {
  const seeded = await seedReport();
  const row = await db.emailDelivery.findFirstOrThrow({
    where: { monthlyHoursReportId: seeded.id, userId: recipientId },
  });
  if (change === "role")
    await db.user.update({
      where: { id: recipientId },
      data: { role: "TUTOR" },
    });
  if (change === "mailbox")
    await db.accountEmail.updateMany({
      where: { userId: recipientId },
      data: { verifiedAt: null },
    });
  if (change === "consent")
    await db.user.update({
      where: { id: recipientId },
      data: { emailInfo: false },
    });
  if (change === "suspended")
    await db.user.update({
      where: { id: recipientId },
      data: { suspendedAt: new Date() },
    });
  if (change === "schedule")
    await db.monthlyHoursSchedule.update({
      where: { id: "program" },
      data: { enabled: false },
    });
  if (change === "feature")
    await db.programFeature.update({
      where: { key: "SERVICE_HOURS" },
      data: { enabled: false },
    });
  if (change === "global")
    await db.programSettings.update({
      where: { id: "program" },
      data: { emailNotificationsEnabled: false },
    });
  expect(await claim(row.id)).toBeNull();
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: row.id } }))
      .status,
  ).toBe("SKIPPED");
});

it("fences expired or stale leases while retiring active legacy leases without altering the saved snapshot", async () => {
  const seeded = await seedReport();
  const row = await db.emailDelivery.findFirstOrThrow({
    where: { monthlyHoursReportId: seeded.id, userId: actorId },
  });
  const staleLease = new Date(Date.now() + 300_000);
  const currentLease = new Date(Date.now() + 600_000);
  const oldAttempt = randomUUID();
  const currentAttempt = randomUUID();
  const expiredLease = new Date(Date.now() - 1_000);
  const expired = await db.emailDelivery.update({
    where: { id: row.id },
    data: {
      status: "SENDING",
      attemptId: oldAttempt,
      attempts: 1,
      leaseUntil: expiredLease,
    },
  });
  expect(
    await admitMonthlyHoursDelivery(db, row.id, expiredLease, oldAttempt),
  ).toBeNull();
  expect(
    await db.emailDelivery.findUniqueOrThrow({ where: { id: row.id } }),
  ).toEqual(expired);
  await db.emailDelivery.update({
    where: { id: row.id },
    data: {
      status: "SENDING",
      attemptId: currentAttempt,
      attempts: 2,
      leaseUntil: currentLease,
    },
  });
  expect(
    await admitMonthlyHoursDelivery(db, row.id, staleLease, oldAttempt),
  ).toBeNull();
  expect(
    await admitMonthlyHoursDelivery(db, row.id, currentLease, oldAttempt),
  ).toBeNull();
  const snapshot = await db.monthlyHoursReport.findUniqueOrThrow({
    where: { id: seeded.id },
  });
  expect(
    await admitMonthlyHoursDelivery(db, row.id, currentLease, currentAttempt),
  ).toBeNull();
  const retired = await db.emailDelivery.findUniqueOrThrow({
    where: { id: row.id },
  });
  expect(retired).toMatchObject({
    status: "SKIPPED",
    lastError: "WORKFLOW_REPLACED",
    attempts: 2,
    attemptId: currentAttempt,
    leaseUntil: null,
  });
  expect(
    (
      await db.monthlyHoursReport.findUniqueOrThrow({
        where: { id: seeded.id },
      })
    ).snapshot,
  ).toEqual(snapshot.snapshot);
});

it("aggregates historical mixed SENT and SKIPPED deliveries as PARTIAL without re-admitting terminal rows", async () => {
  const seeded = await seedReport();
  const rows = await db.emailDelivery.findMany({
    where: { monthlyHoursReportId: seeded.id },
    orderBy: { recipient: "asc" },
  });
  await db.emailDelivery.update({
    where: { id: rows[0]!.id },
    data: { status: "SENT", attempts: 1, completedAt: new Date() },
  });
  await db.emailDelivery.update({
    where: { id: rows[1]!.id },
    data: {
      status: "SKIPPED",
      attempts: 5,
      completedAt: new Date(),
      lastError: "WORKFLOW_REPLACED",
    },
  });
  const report = await getMonthlyHoursReport(db, seeded.id);
  expect(report.status).toBe("PARTIAL");
  expect(report.deliveryCounts.sent).toBe(1);
  expect(report.deliveryCounts.skipped).toBe(1);
  expect(await claim(rows[1]!.id)).toBeNull();
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: rows[0]!.id } }))
      .status,
  ).toBe("SENT");
});

it("cleans IEEE-754 summation drift when exporting a legacy persisted snapshot without altering its contentHash (#1446)", async () => {
  const driftMonth = "2014-08";
  const legacyId = `${prefix}legacy-drifted`;
  const legacyHash = "c".repeat(64);
  await db.monthlyHoursReport.create({
    data: {
      id: legacyId,
      scheduleId: "program",
      month: driftMonth,
      revision: 99,
      configVersion: 1,
      timeZone: "Asia/Shanghai",
      contentHash: legacyHash,
      generationKey: `${prefix}legacy-drift-key`,
      generationHash: "d".repeat(64),
      generatedById: actorId,
      intendedRecipients: [],
      snapshot: {
        schemaVersion: 1,
        month: driftMonth,
        rows: [
          {
            tutorId: `${prefix}drift-a`,
            englishName: "Drift Synthetic 1",
            active: true,
            sessions: 0,
            adjustmentCount: 2,
            earned: 0,
            extras: 50 / 60,
            punishments: 0.1,
            total: 50 / 60 - 0.1,
          },
          {
            tutorId: `${prefix}drift-b`,
            englishName: "Drift Synthetic 2",
            active: true,
            sessions: 0,
            adjustmentCount: 2,
            earned: 0,
            extras: 45 / 60,
            punishments: 0.2,
            total: 45 / 60 - 0.2,
          },
          {
            tutorId: `${prefix}drift-c`,
            englishName: "Drift Synthetic 3",
            active: true,
            sessions: 0,
            adjustmentCount: 1,
            earned: 0,
            extras: 70 / 60,
            punishments: 0,
            total: 70 / 60,
          },
        ],
        totals: {
          tutors: 3,
          sessions: 0,
          earned: 0,
          extras: 50 / 60 + 45 / 60 + 70 / 60,
          punishments: 0.1 + 0.2,
          total: 50 / 60 + 45 / 60 + 70 / 60 - (0.1 + 0.2),
        },
      },
    },
  });
  const legacyCsv = await monthlyHoursCsv(db, legacyId);
  const legacyLines = legacyCsv.content
    .replace(/^\uFEFF/, "")
    .trimEnd()
    .split("\r\n");
  expect(legacyLines.at(-1)).toBe(`${driftMonth},99,,TOTAL,,0,0,2.75,0.3,2.45`);
  expect(legacyCsv.content).not.toContain("2.7500000000000004");
  expect(legacyCsv.content).not.toContain("0.30000000000000004");
  expect(
    (
      await db.monthlyHoursReport.findUniqueOrThrow({
        where: { id: legacyId },
      })
    ).contentHash,
  ).toBe(legacyHash);
});
