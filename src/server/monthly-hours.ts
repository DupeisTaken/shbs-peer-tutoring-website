import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type {
  MonthlyHoursReport,
  MonthlyHoursSchedule,
} from "../../generated/prisma";
import { cleanServiceHoursSum } from "~/lib/service-hours";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { getFeatures } from "~/server/program/features";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import type { DomainDb } from "~/server/transactions";
import { monthlyHoursMonth } from "./monthly-hours-input";
import { toCsv } from "~/lib/csv";

export const monthlyHoursCategory = "monthly_hours";
export const monthlyHoursLock = "monthly-hours-schedule";

const monthlyHoursRowSchema = z.object({
  tutorId: z.string(),
  englishName: z.string(),
  active: z.boolean(),
  sessions: z.number(),
  adjustmentCount: z.number(),
  earned: z.number(),
  extras: z.number(),
  punishments: z.number(),
  total: z.number(),
});
const monthlyHoursSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  month: monthlyHoursMonth,
  rows: z.array(monthlyHoursRowSchema),
  totals: z.object({
    tutors: z.number(),
    sessions: z.number(),
    earned: z.number(),
    extras: z.number(),
    punishments: z.number(),
    total: z.number(),
  }),
});
export type MonthlyHoursSnapshot = z.infer<typeof monthlyHoursSnapshotSchema>;
const recipientSchema = z.object({
  userId: z.string(),
  name: z.string().nullable(),
  role: z.string(),
  email: z.string().nullable(),
  status: z.enum(["QUEUED", "BLOCKED", "SKIPPED"]),
  reason: z.string().nullable(),
});

function monthlyHoursConfig(
  row: MonthlyHoursSchedule | null,
  timeZone: string,
) {
  return {
    enabled: row?.enabled ?? false,
    recipientUserIds: row?.recipientUserIds ?? [],
    dayOfMonth: row?.dayOfMonth ?? 3,
    localTime: row?.localTime ?? "09:00",
    timeZone: row?.timeZone ?? timeZone,
    version: row?.version ?? 0,
    firstReportMonth: row?.firstReportMonth ?? null,
    nextDueAt: row?.nextDueAt ?? null,
  };
}

type MonthlyHoursStaff = {
  userId: string;
  name: string | null;
  role: string;
  emailInfo: boolean;
  addresses: { email: string; primary: boolean }[];
  eligible: boolean;
  reason: string | null;
};

async function staffAccounts(db: DomainDb, selected: string[]) {
  const users = await db.user.findMany({
    where: {
      OR: [{ role: { in: ["ADMIN", "HEAD"] } }, { id: { in: selected } }],
    },
    include: { emails: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  const staff: MonthlyHoursStaff[] = users.map((user) => {
    const addresses = user.emails
      .filter(
        (email) =>
          email.verifiedAt &&
          (email.email === user.email || user.emailSecondaryRecipients),
      )
      .map((email) => ({
        email: email.email,
        primary: email.email === user.email,
      }))
      .sort((a, b) => a.email.localeCompare(b.email));
    const reason =
      user.suspendedAt || user.mergedIntoId || user.recoveryVoidedAt
        ? "UNAVAILABLE_ACCOUNT"
        : !["ADMIN", "HEAD"].includes(user.role)
          ? "ROLE_CHANGED"
          : !addresses.length
            ? "NO_VERIFIED_ADDRESS"
            : !user.emailInfo
              ? "OPTED_OUT"
              : null;
    return {
      userId: user.id,
      name: user.name,
      role: user.role,
      emailInfo: user.emailInfo,
      addresses,
      eligible: !reason,
      reason,
    };
  });
  for (const userId of selected)
    if (!staff.some((user) => user.userId === userId))
      staff.push({
        userId,
        name: null,
        role: "",
        emailInfo: false,
        addresses: [],
        eligible: false,
        reason: "UNAVAILABLE_ACCOUNT",
      });
  return staff;
}

export function monthlyHoursDeliveryCounts(
  deliveries: { status: string; attempts: number }[],
) {
  const counts = {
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
      counts[row.attempts ? "retrying" : "queued"]++;
    else if (row.status === "SENDING") counts.sending++;
    else if (row.status === "SENT") counts.sent++;
    else if (row.status === "FAILED") counts.failed++;
    else if (row.status === "BLOCKED") counts.blocked++;
    else counts.skipped++;
  }
  return counts;
}
function reportSummary(
  row: MonthlyHoursReport & {
    deliveries: { status: string; attempts: number }[];
  },
) {
  const deliveryCounts = monthlyHoursDeliveryCounts(row.deliveries);
  const kinds = Object.values(deliveryCounts).filter(Boolean).length;
  const status =
    kinds > 1
      ? "PARTIAL"
      : deliveryCounts.sending
        ? "SENDING"
        : deliveryCounts.retrying
          ? "RETRYING"
          : deliveryCounts.queued
            ? "QUEUED"
            : deliveryCounts.sent
              ? "SENT"
              : deliveryCounts.failed
                ? "FAILED"
                : deliveryCounts.blocked
                  ? "BLOCKED"
                  : "SKIPPED";
  return {
    id: row.id,
    month: row.month,
    revision: row.revision,
    generatedAt: row.generatedAt,
    dueAt: row.dueAt,
    timeZone: row.timeZone,
    configVersion: row.configVersion,
    reason: row.reason,
    status,
    deliveryCounts,
  };
}

export async function getMonthlyHoursSettings(db: DomainDb, _actorRole: string) {
  const [row, zone, settings, features, reports] = await Promise.all([
    db.monthlyHoursSchedule.findUnique({ where: { id: "program" } }),
    getProgramTimeZone(db),
    db.programSettings.findUnique({ where: { id: "program" } }),
    getFeatures(db),
    db.monthlyHoursReport.findMany({
      orderBy: { generatedAt: "desc" },
      take: 12,
      include: { deliveries: { select: { status: true, attempts: true } } },
    }),
  ]);
  const config = monthlyHoursConfig(row, zone);
  return {
    config,
    staff: await staffAccounts(db, config.recipientUserIds),
    programTimeZone: zone,
    serviceHoursEnabled: features.SERVICE_HOURS,
    optionalEmailEnabled: settings?.emailNotificationsEnabled ?? false,
    transportAvailable: isEmailDeliveryAvailable("PROGRAM"),
    // Saved overview evidence is retained, but stale clients cannot restart it.
    canEdit: false,
    canApply: false,
    canGenerate: false,
    recentReports: reports.map(reportSummary),
    lastGenerationError: row?.lastGenerationError ?? null,
  };
}

export async function getMonthlyHoursReport(db: DomainDb, id: string) {
  const report = await db.monthlyHoursReport.findUnique({
    where: { id },
    include: { deliveries: { orderBy: { createdAt: "asc" } } },
  });
  if (!report)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "This report was not found.",
    });
  const snapshot = monthlyHoursSnapshotSchema.parse(report.snapshot);
  return {
    ...reportSummary(report),
    contentHash: report.contentHash,
    rows: snapshot.rows,
    totals: snapshot.totals,
    intendedRecipients: z
      .array(recipientSchema)
      .parse(report.intendedRecipients),
    deliveries: report.deliveries.map((row) => ({
      id: row.id,
      userId: row.userId,
      recipient: row.recipient.startsWith("unavailable:") ? "" : row.recipient,
      status: row.status,
      attempts: row.attempts,
      lastError: row.lastError,
      completedAt: row.completedAt,
      availableAt: row.availableAt,
    })),
  };
}

export async function monthlyHoursCsv(db: DomainDb, id: string) {
  const report = await getMonthlyHoursReport(db, id);
  const rows: (string | number)[][] = [
    [
      "Month",
      "Revision",
      "Tutor ID",
      "Tutor",
      "Status",
      "Session rows",
      "Earned",
      "Extras",
      "Deductions",
      "Net",
    ],
  ];
  for (const row of report.rows)
    rows.push([
      report.month,
      report.revision,
      row.tutorId,
      row.englishName,
      row.active ? "Active" : "Inactive",
      row.sessions,
      cleanServiceHoursSum(row.earned),
      cleanServiceHoursSum(row.extras),
      cleanServiceHoursSum(row.punishments),
      cleanServiceHoursSum(row.total),
    ]);
  rows.push([
    report.month,
    report.revision,
    "",
    "TOTAL",
    "",
    report.totals.sessions,
    cleanServiceHoursSum(report.totals.earned),
    cleanServiceHoursSum(report.totals.extras),
    cleanServiceHoursSum(report.totals.punishments),
    cleanServiceHoursSum(report.totals.total),
  ]);
  return {
    filename: `service-hours-${report.month}-r${report.revision}.csv`,
    content: `\uFEFF${toCsv(rows)}\r\n`,
  };
}
