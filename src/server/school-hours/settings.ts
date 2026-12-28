import { getProgramTimeZone } from "../program/time-zone";
import { getFeatures } from "../program/features";
import { isEmailDeliveryAvailable } from "../email/sender";
import { lockEntity, type DomainDb } from "../transactions";
import {
  schoolHoursSettingsInput,
  type SchoolHoursSettingsInput,
} from "../school-hours-input";
import {
  nextSchoolHoursOccurrence,
  schoolHoursDueAt,
} from "../school-hours-time";
import {
  actor,
  audit,
  conflict,
  fence,
  invalid,
  schoolHoursCategory,
  schoolHoursConfig,
  schoolHoursConfigSelect,
  schoolHoursLock,
  snapshotTransaction,
} from "./shared";
import { accounting } from "./state";

export async function validateSchoolHoursSettings(
  db: DomainDb,
  raw: SchoolHoursSettingsInput,
) {
  const input = schoolHoursSettingsInput.parse(raw);
  for (const month of Object.keys(input.dateOverrides))
    schoolHoursDueAt(month, input.timeZone, input.dateOverrides);
  if (input.enabled) {
    if (!(await getFeatures(db)).SERVICE_HOURS)
      throw invalid("Service hours is turned off.");
    if (!input.recipientEmails.length)
      throw invalid("Select at least one school recipient.");
    const result = await accounting(db, { includeSources: false });
    if (!result.config?.openingReviewedAt || result.blockers.length)
      throw invalid(
        "Review every opening balance and resolve the ownership blockers before enabling reporting.",
      );
    if (!process.env.AUTH_SECRET?.trim())
      throw invalid("Configure secure report links before enabling reporting.");
  }
  return input;
}

export async function saveSchoolHoursSettings(
  db: DomainDb,
  raw: SchoolHoursSettingsInput,
  actorId: string,
) {
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const input = await validateSchoolHoursSettings(tx, raw);
    const before = await tx.schoolHoursSchedule.findUnique({
      where: { id: "program" },
      select: schoolHoursConfigSelect,
    });
    if ((before?.version ?? 0) !== input.expectedVersion) throw conflict();
    const next = input.enabled
      ? before?.enabled && before.nextMonth
        ? {
            month: before.nextMonth,
            dueAt: schoolHoursDueAt(
              before.nextMonth,
              input.timeZone,
              input.dateOverrides,
            ),
          }
        : nextSchoolHoursOccurrence(new Date(), input)
      : null;
    const { expectedVersion, ...fields } = input;
    // Older clients omit labels. Preserve retained mailboxes' labels while
    // removing labels for deleted recipients; an explicit empty map clears all.
    const recipientLabels =
      input.recipientLabels ??
      Object.fromEntries(
        Object.entries(
          schoolHoursConfig(before, input.timeZone).recipientLabels,
        ).filter(([email]) => input.recipientEmails.includes(email)),
      );
    const row = await tx.schoolHoursSchedule.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        ...fields,
        recipientLabels,
        version: expectedVersion + 1,
        nextMonth: next?.month ?? null,
        nextDueAt: next?.dueAt ?? null,
      },
      update: {
        ...fields,
        recipientLabels,
        version: expectedVersion + 1,
        nextMonth: next?.month ?? null,
        nextDueAt: next?.dueAt ?? null,
        lastGenerationError: null,
      },
      select: schoolHoursConfigSelect,
    });
    await tx.emailDelivery.updateMany({
      where: {
        category: schoolHoursCategory,
        status: { in: ["PENDING", "FAILED", "BLOCKED"] },
        OR: [
          { recipient: { notIn: input.recipientEmails } },
          ...(!input.enabled ? [{ schoolHoursReminderSourceId: null }] : []),
        ],
      },
      data: {
        status: "SKIPPED",
        lastError: input.enabled ? "RECIPIENT_REMOVED" : "SCHEDULE_OFF",
        completedAt: new Date(),
        leaseUntil: null,
      },
    });
    await audit(
      tx,
      actorId,
      "save",
      "program",
      {
        version: row.version,
        enabled: row.enabled,
        recipientCount: row.recipientEmails.length,
      },
      actorRow.name ?? actorRow.username ?? null,
    );
    return { config: schoolHoursConfig(row, row.timeZone) };
  });
}

function deliveryCounts(deliveries: { status: string; attempts: number }[]) {
  const result = {
    queued: 0,
    retrying: 0,
    sending: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
    blocked: 0,
  };
  for (const row of deliveries) {
    if (row.status === "PENDING")
      result[row.attempts ? "retrying" : "queued"]++;
    else if (row.status === "SENDING") result.sending++;
    else if (row.status === "SENT") result.sent++;
    else if (row.status === "FAILED") result.failed++;
    else if (row.status === "SKIPPED") result.skipped++;
    else if (row.status === "BLOCKED") result.blocked++;
  }
  return result;
}

export async function getSchoolHoursSettings(db: DomainDb, role: string) {
  const [row, reports, zone, features, program] = await Promise.all([
    db.schoolHoursSchedule.findUnique({
      where: { id: "program" },
      select: {
        enabled: true,
        recipientEmails: true,
        recipientLabels: true,
        timeZone: true,
        includeStatistics: true,
        dateOverrides: true,
        version: true,
        baselineVersion: true,
        openingReviewedAt: true,
        nextMonth: true,
        nextDueAt: true,
        headReportId: true,
      },
    }),
    db.schoolHoursReport.findMany({
      orderBy: { generatedAt: "desc" },
      take: 24,
      select: {
        id: true,
        month: true,
        revision: true,
        generatedAt: true,
        predecessorId: true,
        supersedesId: true,
        supersededById: true,
        linkRevokedAt: true,
        linkVersion: true,
        deliveries: {
          where: { schoolHoursReminderSourceId: null },
          select: { status: true, attempts: true },
        },
      },
    }),
    getProgramTimeZone(db),
    getFeatures(db),
    db.programSettings.findUnique({
      where: { id: "program" },
      select: { emailNotificationsEnabled: true },
    }),
  ]);
  return {
    config: schoolHoursConfig(row, zone),
    canApply: ["ADMIN", "HEAD"].includes(role),
    canEdit: ["ADMIN", "HEAD", "COORDINATOR"].includes(role),
    canGenerate: ["ADMIN", "HEAD"].includes(role),
    serviceHoursEnabled: features.SERVICE_HOURS,
    transportAvailable: isEmailDeliveryAvailable("PROGRAM"),
    optionalEmailEnabled: program?.emailNotificationsEnabled ?? false,
    headReportId: row?.headReportId ?? null,
    recentReports: reports.map((report) => ({
      id: report.id,
      month: report.month,
      revision: report.revision,
      generatedAt: report.generatedAt,
      predecessorId: report.predecessorId,
      supersedesId: report.supersedesId,
      supersededById: report.supersededById,
      revokedAt: report.linkRevokedAt,
      linkVersion: report.linkVersion,
      head: row?.headReportId === report.id,
      deliveryCounts: deliveryCounts(report.deliveries),
      status: report.supersededById
        ? "SUPERSEDED"
        : report.linkRevokedAt
          ? "REVOKED"
          : "ISSUED",
    })),
  };
}
