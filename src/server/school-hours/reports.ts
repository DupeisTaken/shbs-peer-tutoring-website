import { TRPCError } from "@trpc/server";
import { lockEntity, type DomainDb } from "../transactions";
import { schoolHoursSnapshotSchema } from "../school-hours-input";
import {
  issueSchoolHoursToken,
  schoolHoursTokenHash,
  schoolHoursTokenMatches,
} from "../school-hours-link";
import {
  publicSchoolHoursReport,
  schoolHoursCsv as publicSchoolHoursCsv,
} from "../school-hours-public";
import {
  actor,
  audit,
  conflict,
  fence,
  invalid,
  schoolHoursLock,
  snapshotTransaction,
} from "./shared";

export async function getSchoolHoursReport(
  db: DomainDb,
  id: string,
  options?: { includeLinkUrl?: boolean },
) {
  const report = await db.schoolHoursReport.findUnique({
    where: { id },
    select: {
      snapshot: true,
      generatedAt: true,
      configVersion: true,
      baselineVersion: true,
      reason: true,
      linkVersion: true,
      linkRevokedAt: true,
      linkTokenHash: true,
      supersededById: true,
      deliveries: {
        select: {
          id: true,
          recipient: true,
          status: true,
          attempts: true,
          lastError: true,
          completedAt: true,
          availableAt: true,
          schoolHoursLinkOpenedAt: true,
          schoolHoursReminderSourceId: true,
          schoolHoursScheduledFor: true,
        },
      },
    },
  });
  if (!report) throw new TRPCError({ code: "NOT_FOUND" });
  let linkUrl: string | null = null;
  if (
    options?.includeLinkUrl !== false &&
    !report.linkRevokedAt &&
    !report.supersededById
  ) {
    try {
      const token = issueSchoolHoursToken(id, report.linkVersion);
      if (schoolHoursTokenMatches(token, report.linkTokenHash))
        linkUrl = `/reports/service-hours/${token}`;
    } catch {
      /* History and CSV remain readable if link issuance is unavailable. */
    }
  }
  return {
    ...schoolHoursSnapshotSchema.parse(report.snapshot),
    generatedAt: report.generatedAt,
    id,
    configVersion: report.configVersion,
    baselineVersion: report.baselineVersion,
    reason: report.reason,
    deliveries: report.deliveries,
    linkVersion: report.linkVersion,
    revokedAt: report.linkRevokedAt,
    supersededById: report.supersededById,
    linkUrl,
  };
}

export async function schoolHoursCsv(db: DomainDb, id: string) {
  const report = await getSchoolHoursReport(db, id, { includeLinkUrl: false });
  return publicSchoolHoursCsv(
    publicSchoolHoursReport({
      ...report,
      generatedAt: report.generatedAt.toISOString(),
    }),
  );
}

export async function retrySchoolHoursReport(
  db: DomainDb,
  id: string,
  actorId: string,
) {
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const [report, config] = await Promise.all([
      tx.schoolHoursReport.findUnique({
        where: { id },
        select: { linkRevokedAt: true, supersededById: true },
      }),
      tx.schoolHoursSchedule.findUnique({
        where: { id: "program" },
        select: { enabled: true, recipientEmails: true },
      }),
    ]);
    if (
      !report ||
      !config?.enabled ||
      report.linkRevokedAt ||
      report.supersededById
    )
      throw invalid(
        "This report cannot be sent. Check its current link and schedule.",
      );
    const result = await tx.emailDelivery.updateMany({
      where: {
        schoolHoursReportId: id,
        schoolHoursReminderSourceId: null,
        recipient: { in: config.recipientEmails },
        status: { in: ["FAILED", "BLOCKED"] },
      },
      data: {
        status: "PENDING",
        attempts: 0,
        availableAt: new Date(),
        completedAt: null,
        leaseUntil: null,
        lastError: null,
      },
    });
    await audit(
      tx,
      actorId,
      "retry",
      id,
      { retried: result.count },
      actorRow.name ?? actorRow.username ?? null,
    );
    return { retried: result.count };
  });
}

export async function changeSchoolHoursLink(
  db: DomainDb,
  id: string,
  actorId: string,
  reissue: boolean,
  expectedLinkVersion: number,
) {
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const report = await tx.schoolHoursReport.findUnique({
      where: { id },
      select: {
        linkVersion: true,
        supersededById: true,
        linkRevokedAt: true,
      },
    });
    if (!report) throw new TRPCError({ code: "NOT_FOUND" });
    if (expectedLinkVersion !== report.linkVersion) throw conflict();
    if (reissue && report.supersededById)
      throw invalid("A superseded issue cannot receive a new link.");
    // Revocation changes the reviewed link state too. Advancing its version
    // prevents an older reissue confirmation from silently undoing revocation.
    // A fresh repeat revoke is a no-op and does not consume another version.
    if (!reissue && report.linkRevokedAt)
      return { revoked: true as const, linkVersion: report.linkVersion };
    const linkVersion = report.linkVersion + 1,
      token = reissue ? issueSchoolHoursToken(id, linkVersion) : null;
    await tx.schoolHoursReport.update({
      where: { id },
      data: reissue
        ? {
            linkVersion,
            linkTokenHash: schoolHoursTokenHash(token!),
            linkRevokedAt: null,
          }
        : { linkVersion, linkRevokedAt: new Date() },
      select: { id: true },
    });
    // Settle reminders bound to the invalidated capability immediately, so a
    // fresh personal link never shows an old reminder as still scheduled.
    await tx.emailDelivery.updateMany({
      where: {
        schoolHoursReportId: id,
        schoolHoursReminderSourceId: { not: null },
        status: { in: ["PENDING", "BLOCKED", "FAILED"] },
      },
      data: {
        status: "SKIPPED",
        lastError: reissue ? "LINK_CHANGED" : "LINK_REVOKED",
        completedAt: new Date(),
        leaseUntil: null,
      },
    });
    await audit(
      tx,
      actorId,
      reissue ? "reissueLink" : "revokeLink",
      id,
      {
        linkVersion,
      },
      actorRow.name ?? actorRow.username ?? null,
    );
    return reissue
      ? { linkVersion, url: `/reports/service-hours/${token!}` }
      : { revoked: true as const, linkVersion };
  });
}
