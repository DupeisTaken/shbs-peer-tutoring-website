import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import {
  generateMonthlyHours,
  getMonthlyHoursReport,
  monthlyHoursCsv,
  previewMonthlyHours,
  retryMonthlyHoursReport,
  saveMonthlyHoursSettings,
  sweepMonthlyHours,
} from "./monthly-hours";
import {
  admitMonthlyHoursDelivery,
  finishMonthlyHoursDelivery,
} from "./monthly-hours-delivery";
import { monthlyHoursEmailCopy } from "./monthly-hours-email";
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
const settingsInput = (expectedVersion = 0) => ({
  enabled: true,
  recipientUserIds: [actorId, recipientId],
  dayOfMonth: 3,
  localTime: "09:00",
  timeZone: "Asia/Shanghai",
  expectedVersion,
});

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
  await db.tutor.createMany({
    data: [
      {
        id: `${prefix}active`,
        englishName: "Duplicate synthetic name",
        status: "ACTIVE",
      },
      {
        id: `${prefix}inactive`,
        englishName: "Duplicate synthetic name",
        status: "ARCHIVED",
      },
      { id: `${prefix}zero`, englishName: "=SUM(1,2)", status: "OPTED_OUT" },
      { id: `${prefix}empty`, englishName: "No evidence", status: "ACTIVE" },
    ],
  });
  await db.term.create({
    data: {
      id: `${prefix}term`,
      name: "Synthetic historical term",
      schoolYear: "14-15",
      quarter: "Q1",
      active: false,
    },
  });
  await db.pairing.create({
    data: {
      id: `${prefix}pairing`,
      tutorId: `${prefix}zero`,
      termId: `${prefix}term`,
      subject: "Synthetic",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
    },
  });
  await db.session.create({
    data: {
      id: `${prefix}session`,
      tutorId: `${prefix}zero`,
      pairingId: `${prefix}pairing`,
      date: new Date("2014-09-01T00:00:00Z"),
      month,
      schoolYear: "14-15",
      quarter: "Q1",
      startMin: 900,
      endMin: 960,
      durationMin: 60,
      shFactor: 0,
      shCount: 0,
    },
  });
  await db.serviceHourAdjustment.createMany({
    data: [
      {
        id: `${prefix}extra`,
        tutorId: `${prefix}active`,
        month,
        schoolYear: "14-15",
        quarter: "Q1",
        type: "EXTRA",
        amount: 1 / 60,
      },
      {
        id: `${prefix}penalty`,
        tutorId: `${prefix}inactive`,
        month,
        schoolYear: "14-15",
        quarter: "Q1",
        type: "PUNISHMENT",
        amount: 0.25,
        reason: "Never emailed synthetic private reason",
      },
    ],
  });
});
beforeEach(async () => {
  transport.available = true;
  await cleanReports();
  // Only this suite's singleton fields are reset. Other program configuration stays intact.
  await db.monthlyHoursSchedule.upsert({
    where: { id: "program" },
    create: { id: "program" },
    update: {
      enabled: false,
      version: 0,
      recipientUserIds: [],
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
  await db.serviceHourAdjustment.update({
    where: { id: `${prefix}extra` },
    data: { amount: 1 / 60 },
  });
  await saveMonthlyHoursSettings(db, settingsInput(), actorId);
});
afterAll(async () => {
  await cleanReports();
  await db.auditLog.deleteMany({
    where: {
      OR: [
        { userId: { in: [actorId, recipientId] } },
        { operation: "monthlyHours.sweep", entityId: { startsWith: prefix } },
      ],
    },
  });
  await db.session.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.serviceHourAdjustment.deleteMany({
    where: { id: { startsWith: prefix } },
  });
  await db.pairing.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.tutor.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.term.deleteMany({ where: { id: `${prefix}term` } });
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
  vi.unstubAllEnvs();
});

async function generate(targetMonth = month, reason?: string) {
  const preview = await previewMonthlyHours(db, targetMonth);
  return generateMonthlyHours(
    db,
    {
      month: targetMonth,
      expectedVersion: preview.configVersion,
      expectedContentHash: preview.contentHash,
      expectedLatestRevision: preview.latestRevision,
      requestId: randomUUID(),
      ...(reason ? { reason } : {}),
    },
    actorId,
  );
}
async function claim(id: string) {
  const candidate = await db.emailDelivery.findUniqueOrThrow({ where: { id } });
  // The dispatcher never leases terminal rows. Preserve that constraint while
  // allowing individual tests to simulate an expired/replaced active lease.
  if (!["PENDING", "SENDING"].includes(candidate.status)) return null;
  const leaseUntil = new Date(Date.now() + 300_000);
  const row = await db.emailDelivery.update({
    where: { id },
    data: { leaseUntil },
  });
  return admitMonthlyHoursDelivery(db, id, leaseUntil, row.attemptId);
}

async function readOnlyPreview() {
  return db.$transaction(
    async (tx) => {
      // A database read-only transaction fails any accidental report, outbox,
      // audit or identity-fence write rather than merely comparing row counts.
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return previewMonthlyHours(tx, month);
    },
    { isolationLevel: "RepeatableRead" },
  );
}

async function previewWriteCounts() {
  return Promise.all([
    db.monthlyHoursReport.count(),
    db.emailDelivery.count(),
    db.auditLog.count(),
  ]);
}

it("renders the exact read-only delivery preview with inert links and escaped names", async () => {
  const tutorId = `${prefix}zero`;
  const original = await db.tutor.findUniqueOrThrow({ where: { id: tutorId } });
  await db.tutor.update({
    where: { id: tutorId },
    data: { englishName: "<script>Synthetic preview name</script>" },
  });
  try {
    const before = await previewWriteCounts();
    const preview = await readOnlyPreview();
    expect(preview.email).toEqual(
      monthlyHoursEmailCopy({
        snapshot: {
          schemaVersion: 1,
          month,
          rows: preview.rows,
          totals: preview.totals,
        },
        revision: 1,
        generatedAt: preview.generatedAt,
        timeZone: preview.timeZone,
        reason: null,
        reportUrl: "#report-preview",
        unsubscribeUrl: "#unsubscribe-preview",
        preview: true,
      }),
    );
    expect(preview.email.subject).toContain("r1");
    expect(preview.email.html).toContain(
      "&lt;script&gt;Synthetic preview name&lt;/script&gt;",
    );
    expect(preview.email.html).not.toContain("<script>");
    expect(preview.email.html).not.toMatch(/<a\b|\bhref=/i);
    expect(preview.email.html).toContain('aria-disabled="true"');
    expect(preview.email.text).toContain("preview only / 仅供预览");
    expect(`${preview.email.html}${preview.email.text}`).not.toContain(
      "#report-preview",
    );
    expect(`${preview.email.html}${preview.email.text}`).not.toContain(
      "#unsubscribe-preview",
    );
    expect(`${preview.email.html}${preview.email.text}`).not.toContain(
      "token=",
    );
    expect(`${preview.email.html}${preview.email.text}`).not.toContain(
      "Never emailed synthetic private reason",
    );
    expect(await previewWriteCounts()).toEqual(before);
  } finally {
    await db.tutor.update({
      where: { id: tutorId },
      data: { englishName: original.englishName },
    });
  }
});

it("previews the next revision without changing its content hash or creating delivery evidence", async () => {
  const first = await generate();
  const before = await previewWriteCounts();
  const preview = await readOnlyPreview();
  expect(preview.latestRevision).toBe(first.revision);
  expect(preview.email.subject).toContain("r2");
  expect(preview.email.text).toContain("replaces r1");
  expect(preview.email).toEqual(
    monthlyHoursEmailCopy({
      snapshot: {
        schemaVersion: 1,
        month,
        rows: preview.rows,
        totals: preview.totals,
      },
      revision: 2,
      generatedAt: preview.generatedAt,
      timeZone: preview.timeZone,
      reason: null,
      reportUrl: "#report-preview",
      unsubscribeUrl: "#unsubscribe-preview",
      preview: true,
    }),
  );
  expect(preview.contentHash).toBe(
    (await getMonthlyHoursReport(db, first.reportId)).contentHash,
  );
  expect(await previewWriteCounts()).toEqual(before);
});

it("snapshots all scoped evidence, zero-credit and inactive rows without merging duplicate names", async () => {
  const result = await generate();
  const report = await getMonthlyHoursReport(db, result.reportId);
  expect(report.rows.map((row) => row.tutorId)).toEqual(
    expect.arrayContaining([
      `${prefix}active`,
      `${prefix}inactive`,
      `${prefix}zero`,
    ]),
  );
  expect(report.rows.some((row) => row.tutorId === `${prefix}empty`)).toBe(
    false,
  );
  expect(
    report.rows.filter((row) => row.englishName === "Duplicate synthetic name"),
  ).toHaveLength(2);
  expect(report.totals.total).toBeCloseTo(1 / 60 - 0.25);
  expect(
    report.rows.find((row) => row.tutorId === `${prefix}zero`)?.sessions,
  ).toBe(1);
  expect(JSON.stringify(report)).not.toContain(
    "Never emailed synthetic private reason",
  );
  const csv = await monthlyHoursCsv(db, report.id);
  expect(csv.content).toContain("'=SUM(1,2)");
  expect(csv.content).toContain("\uFEFF");
});

it("concurrent idempotent generation creates one report and mailbox set", async () => {
  const preview = await previewMonthlyHours(db, month);
  const input = {
    month,
    expectedVersion: preview.configVersion,
    expectedContentHash: preview.contentHash,
    expectedLatestRevision: 0,
    requestId: randomUUID(),
  };
  const [one, two] = await Promise.all([
    generateMonthlyHours(db, input, actorId),
    generateMonthlyHours(db, input, actorId),
  ]);
  expect(two).toEqual(one);
  expect(await db.monthlyHoursReport.count({ where: { month } })).toBe(1);
  expect(
    await db.emailDelivery.count({
      where: { monthlyHoursReportId: one.reportId },
    }),
  ).toBe(2);
});

it("a rolled-back snapshot transaction leaves no report or partial outbox", async () => {
  const preview = await previewMonthlyHours(db, month);
  await expect(
    db.$transaction(
      async (tx) => {
        await generateMonthlyHours(
          tx,
          {
            month,
            expectedVersion: preview.configVersion,
            expectedContentHash: preview.contentHash,
            expectedLatestRevision: 0,
            requestId: randomUUID(),
          },
          actorId,
        );
        throw new Error("Synthetic transaction rollback");
      },
      { isolationLevel: "RepeatableRead" },
    ),
  ).rejects.toThrow("Synthetic transaction rollback");
  expect(await db.monthlyHoursReport.count({ where: { month } })).toBe(0);
  expect(
    await db.emailDelivery.count({
      where: { category: "monthly_hours", userId: actorId },
    }),
  ).toBe(0);
});

it("late corrections require reviewed revisions and cannot alter the original snapshot", async () => {
  const first = await generate();
  const original = await getMonthlyHoursReport(db, first.reportId);
  await db.serviceHourAdjustment.update({
    where: { id: `${prefix}extra` },
    data: { amount: 2 },
  });
  await expect(generate()).rejects.toThrow("reason");
  const revised = await generate(month, "Synthetic corrected interview credit");
  expect(revised.revision).toBe(2);
  expect((await getMonthlyHoursReport(db, first.reportId)).rows).toEqual(
    original.rows,
  );
  expect((await getMonthlyHoursReport(db, revised.reportId)).totals.total).toBe(
    1.75,
  );
});

it("recipient ownership or consent drift invalidates a reviewed preview", async () => {
  const preview = await previewMonthlyHours(db, month);
  await db.user.update({
    where: { id: recipientId },
    data: { emailInfo: false },
  });
  await expect(
    generateMonthlyHours(
      db,
      {
        month,
        expectedVersion: preview.configVersion,
        expectedContentHash: preview.contentHash,
        expectedLatestRevision: 0,
        requestId: randomUUID(),
      },
      actorId,
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.monthlyHoursReport.count({ where: { month } })).toBe(0);
});

it("rejects manual snapshots between local month-end and UTC accounting month-end", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2014-09-30T16:30:00Z"));
  try {
    await expect(previewMonthlyHours(db, month)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  } finally {
    vi.useRealTimers();
  }
});

it("restored transport requeues blocked frozen mailboxes without revising the report", async () => {
  transport.available = false;
  const result = await generate();
  expect(result.blocked).toBe(2);
  expect(await retryMonthlyHoursReport(db, result.reportId, actorId)).toEqual({
    queued: 0,
  });
  const before = await db.monthlyHoursReport.findUniqueOrThrow({
    where: { id: result.reportId },
  });
  transport.available = true;
  expect(await retryMonthlyHoursReport(db, result.reportId, actorId)).toEqual({
    queued: 2,
  });
  expect(
    (
      await db.monthlyHoursReport.findUniqueOrThrow({
        where: { id: result.reportId },
      })
    ).snapshot,
  ).toEqual(before.snapshot);
});

it("disabling remains available after recipient authority or transport is lost", async () => {
  await db.user.update({ where: { id: recipientId }, data: { role: "TUTOR" } });
  transport.available = false;
  const saved = await saveMonthlyHoursSettings(
    db,
    { ...settingsInput(1), enabled: false },
    actorId,
  );
  expect(saved.config.enabled).toBe(false);
  expect(saved.config.nextDueAt).toBeNull();
  transport.available = true;
  await db.user.update({ where: { id: recipientId }, data: { role: "ADMIN" } });
  const enabled = await saveMonthlyHoursSettings(db, settingsInput(2), actorId);
  expect(enabled.config.nextDueAt!.getTime()).toBeGreaterThan(Date.now());
});

it("bounded restart sweeps skip manual first reports and never duplicate a changed configuration month", async () => {
  await generate();
  await db.monthlyHoursSchedule.update({
    where: { id: "program" },
    data: {
      firstReportMonth: month,
      nextReportMonth: month,
      nextDueAt: new Date("2014-10-03T01:00:00Z"),
    },
  });
  await Promise.all([
    sweepMonthlyHours(db, new Date("2014-12-03T01:00:00Z")),
    sweepMonthlyHours(db, new Date("2014-12-03T01:00:00Z")),
  ]);
  expect(await db.monthlyHoursReport.count({ where: { month } })).toBe(1);
  expect(
    await db.monthlyHoursReport.count({ where: { month: "2014-10" } }),
  ).toBeLessThanOrEqual(1);
  await saveMonthlyHoursSettings(
    db,
    { ...settingsInput(1), localTime: "10:00" },
    actorId,
  );
  await sweepMonthlyHours(db, new Date("2014-12-03T01:00:00Z"));
  expect(await db.monthlyHoursReport.count({ where: { month } })).toBe(1);
});

it.each([
  "role",
  "mailbox",
  "consent",
  "suspended",
  "schedule",
  "feature",
  "global",
])("blocks new SMTP admission after %s revocation", async (change) => {
  const result = await generate();
  const row = await db.emailDelivery.findFirstOrThrow({
    where: { monthlyHoursReportId: result.reportId, userId: recipientId },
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

it("fences expired or stale leases and completions while retiring old attempts without another award", async () => {
  const result = await generate();
  const row = await db.emailDelivery.findFirstOrThrow({
    where: { monthlyHoursReportId: result.reportId, userId: actorId },
  });
  const staleLease = new Date(Date.now() + 300_000);
  const currentLease = new Date(Date.now() + 600_000);
  const oldAttempt = randomUUID();
  const currentAttempt = randomUUID();
  // These attempts were admitted by the pre-upgrade worker. The retired
  // dispatcher can drain them, but must not borrow a successor's lease.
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
  await finishMonthlyHoursDelivery(db, row.id, oldAttempt, true);
  expect(
    await db.emailDelivery.findUniqueOrThrow({ where: { id: row.id } }),
  ).toMatchObject({
    status: "SENDING",
    attemptId: currentAttempt,
    leaseUntil: currentLease,
  });
  expect(
    await admitMonthlyHoursDelivery(db, row.id, currentLease, oldAttempt),
  ).toBeNull();
  const snapshot = await db.monthlyHoursReport.findUniqueOrThrow({
    where: { id: result.reportId },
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
  await finishMonthlyHoursDelivery(db, row.id, currentAttempt, true);
  expect(
    await db.emailDelivery.findUniqueOrThrow({ where: { id: row.id } }),
  ).toEqual(retired);
  expect(await retryMonthlyHoursReport(db, result.reportId, actorId)).toEqual({
    queued: 0,
  });
  expect(
    (
      await db.monthlyHoursReport.findUniqueOrThrow({
        where: { id: result.reportId },
      })
    ).snapshot,
  ).toEqual(snapshot.snapshot);
});

it("preserves accepted pre-upgrade mail and retires its failed counterpart without a retry", async () => {
  const result = await generate();
  const rows = await db.emailDelivery.findMany({
    where: { monthlyHoursReportId: result.reportId },
    orderBy: { recipient: "asc" },
  });
  const acceptedAttempt = randomUUID();
  const failedAttempt = randomUUID();
  await db.emailDelivery.update({
    where: { id: rows[0]!.id },
    data: { status: "SENDING", attemptId: acceptedAttempt, attempts: 1 },
  });
  await finishMonthlyHoursDelivery(db, rows[0]!.id, acceptedAttempt, true);
  await db.emailDelivery.update({
    where: { id: rows[1]!.id },
    data: { status: "SENDING", attemptId: failedAttempt, attempts: 5 },
  });
  await finishMonthlyHoursDelivery(db, rows[1]!.id, failedAttempt, false);
  const report = await getMonthlyHoursReport(db, result.reportId);
  expect(report.status).toBe("PARTIAL");
  expect(report.deliveryCounts.sent).toBe(1);
  expect(report.deliveryCounts.skipped).toBe(1);
  expect(await claim(rows[1]!.id)).toBeNull();
  expect(await retryMonthlyHoursReport(db, result.reportId, actorId)).toEqual({
    queued: 0,
  });
  expect(
    (await db.emailDelivery.findUniqueOrThrow({ where: { id: rows[0]!.id } }))
      .status,
  ).toBe("SENT");
});

it("missing-mailbox recovery never retargets a saved receipt to a newly verified address", async () => {
  await db.accountEmail.updateMany({
    where: { userId: recipientId },
    data: { verifiedAt: null },
  });
  const result = await generate();
  expect(result.blocked).toBe(1);
  await db.accountEmail.updateMany({
    where: { userId: recipientId },
    data: { verifiedAt: new Date() },
  });
  expect(await retryMonthlyHoursReport(db, result.reportId, actorId)).toEqual({
    queued: 0,
  });
  const report = await getMonthlyHoursReport(db, result.reportId);
  expect(
    report.intendedRecipients.find((person) => person.userId === recipientId)
      ?.email,
  ).toBeNull();
});

it("cleans IEEE-754 summation drift on fractional totals in persisted snapshots and CSV exports (#1446)", async () => {
  const driftMonth = "2014-08";
  const driftTutors = [
    `${prefix}drift-a`,
    `${prefix}drift-b`,
    `${prefix}drift-c`,
  ];
  await db.tutor.createMany({
    data: driftTutors.map((id, idx) => ({
      id,
      englishName: `Drift Synthetic ${idx + 1}`,
      status: "ACTIVE" as const,
    })),
  });
  await db.serviceHourAdjustment.createMany({
    data: [
      {
        id: `${prefix}drift-extra-a`,
        tutorId: driftTutors[0]!,
        month: driftMonth,
        schoolYear: "14-15",
        quarter: "Q1",
        type: "EXTRA",
        amount: 50 / 60,
      },
      {
        id: `${prefix}drift-extra-b`,
        tutorId: driftTutors[1]!,
        month: driftMonth,
        schoolYear: "14-15",
        quarter: "Q1",
        type: "EXTRA",
        amount: 45 / 60,
      },
      {
        id: `${prefix}drift-extra-c`,
        tutorId: driftTutors[2]!,
        month: driftMonth,
        schoolYear: "14-15",
        quarter: "Q1",
        type: "EXTRA",
        amount: 70 / 60,
      },
      {
        id: `${prefix}drift-pen-a`,
        tutorId: driftTutors[0]!,
        month: driftMonth,
        schoolYear: "14-15",
        quarter: "Q1",
        type: "PUNISHMENT",
        amount: 0.1,
      },
      {
        id: `${prefix}drift-pen-b`,
        tutorId: driftTutors[1]!,
        month: driftMonth,
        schoolYear: "14-15",
        quarter: "Q1",
        type: "PUNISHMENT",
        amount: 0.2,
      },
    ],
  });
  try {
    const generated = await generate(driftMonth);
    const report = await getMonthlyHoursReport(db, generated.reportId);
    expect(report.totals.extras).toBe(2.75);
    expect(report.totals.punishments).toBe(0.3);
    expect(report.totals.total).toBe(2.45);

    const persisted = await db.monthlyHoursReport.findUniqueOrThrow({
      where: { id: generated.reportId },
    });
    expect(
      (persisted.snapshot as { totals: Record<string, number> }).totals,
    ).toMatchObject({
      earned: 0,
      extras: 2.75,
      punishments: 0.3,
      total: 2.45,
    });

    const csv = await monthlyHoursCsv(db, report.id);
    const lines = csv.content.replace(/^\uFEFF/, "").trimEnd().split("\r\n");
    expect(lines.at(-1)).toBe(`${driftMonth},1,,TOTAL,,0,0,2.75,0.3,2.45`);
    expect(csv.content).not.toContain("2.7500000000000004");
    expect(csv.content).not.toContain("0.30000000000000004");

    // A historical snapshot persisted before the fix with drifted totals also
    // exports cleanly in CSV without altering its stored snapshot or contentHash.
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
          rows: report.rows,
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
    expect(legacyLines.at(-1)).toBe(
      `${driftMonth},99,,TOTAL,,0,0,2.75,0.3,2.45`,
    );
    expect(
      (
        await db.monthlyHoursReport.findUniqueOrThrow({
          where: { id: legacyId },
        })
      ).contentHash,
    ).toBe(legacyHash);
  } finally {
    await db.serviceHourAdjustment.deleteMany({
      where: { id: { startsWith: `${prefix}drift-` } },
    });
    await db.tutor.deleteMany({
      where: { id: { in: driftTutors } },
    });
  }
});
