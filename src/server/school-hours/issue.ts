import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SchoolHoursSchedule } from "../../../generated/prisma";
import { getFeatures } from "../program/features";
import { isEmailDeliveryAvailable } from "../email/sender";
import {
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "../transactions";
import {
  schoolHoursGenerateInput,
  type SchoolHoursGenerateInput,
} from "../school-hours-input";
import { schoolHoursDueAt, shiftMonth } from "../school-hours-time";
import {
  issueSchoolHoursToken,
  schoolHoursTokenHash,
} from "../school-hours-link";
import {
  actor,
  audit,
  conflict,
  digest,
  fence,
  invalid,
  schoolHoursCategory,
  schoolHoursLock,
  snapshotTransaction,
  type Baseline,
} from "./shared";
import { preview } from "./preview";

async function createReport(
  tx: TransactionDb,
  config: Pick<
    SchoolHoursSchedule,
    "version" | "baselineVersion" | "headReportId" | "timeZone" | "recipientEmails"
  >,
  month: string,
  generationKey: string,
  generationHash: string,
  actorId: string | null,
  actorName: string | null,
  reason: string | null,
  dueAt: Date | null,
  expected?: SchoolHoursGenerateInput,
  precomputedPreview?: Awaited<ReturnType<typeof preview>>,
) {
  const result = precomputedPreview ?? (await preview(tx, month));
  if (
    expected &&
    (expected.expectedVersion !== config.version ||
      expected.expectedBaselineVersion !== config.baselineVersion ||
      expected.expectedHeadId !== config.headReportId ||
      expected.expectedContentHash !== result.contentHash)
  )
    throw conflict();
  if (result.blockers.length) throw invalid(result.blockers[0]!.message);
  if (result.supersedesId && !reason)
    throw invalid("Give a reason for the incremental correction.");
  const id = randomUUID();
  const baseline: Baseline = {
    people: result.rows.map((row) => ({
      beneficiaryId: row.beneficiaryId,
      schoolAccountKey: row.schoolAccountKey,
      components: row.current,
      carryHours: row.carryOutHours ?? "0",
      provenanceUserIds: [
        ...new Set([
          ...(result.state.current.people.get(row.beneficiaryId)
            ?.provenanceUserIds ?? []),
          ...(result.state.previous.get(row.beneficiaryId)?.provenanceUserIds ??
            []),
        ]),
      ],
      provenanceTutorIds: [
        ...new Set([
          ...(result.state.current.people.get(row.beneficiaryId)
            ?.provenanceTutorIds ?? []),
          ...(result.state.previous.get(row.beneficiaryId)
            ?.provenanceTutorIds ?? []),
        ]),
      ],
    })),
    sources: result.state.current.sources,
    consumedOpeningIds: [
      ...new Set([
        ...result.state.consumedOpeningIds,
        ...result.state.opening.people.map((person) => person.beneficiaryId),
      ]),
    ].sort(),
  };
  const report = await tx.schoolHoursReport.create({
    data: {
      id,
      scheduleId: "program",
      month,
      revision: result.revision,
      predecessorId: config.headReportId,
      supersedesId: result.supersedesId,
      configVersion: config.version,
      baselineVersion: config.baselineVersion,
      timeZone: config.timeZone,
      generatedAt: new Date(result.snapshot.generatedAt),
      dueAt,
      snapshot: result.snapshot,
      sourceBaseline: baseline,
      intendedRecipients: config.recipientEmails,
      contentHash: result.contentHash,
      generationKey,
      generationHash,
      generatedById: actorId,
      reason,
      linkTokenHash: schoolHoursTokenHash(issueSchoolHoursToken(id, 1)),
    },
    select: { revision: true },
  });
  if (result.supersedesId) {
    await tx.schoolHoursReport.update({
      where: { id: result.supersedesId },
      data: { supersededById: id },
      select: { id: true },
    });
    await tx.emailDelivery.updateMany({
      where: {
        schoolHoursReportId: result.supersedesId,
        status: { in: ["PENDING", "FAILED", "BLOCKED"] },
      },
      data: {
        status: "SKIPPED",
        lastError: "SUPERSEDED",
        completedAt: new Date(),
        leaseUntil: null,
      },
    });
  }
  const program = await tx.programSettings.findUnique({
    where: { id: "program" },
    select: { emailNotificationsEnabled: true },
  });
  const blocked = !program?.emailNotificationsEnabled
    ? "EMAIL_OFF"
    : !isEmailDeliveryAvailable("PROGRAM")
      ? "TRANSPORT_UNAVAILABLE"
      : null;
  const queued = blocked ? 0 : config.recipientEmails.length;
  await tx.emailDelivery.createMany({
    data: config.recipientEmails.map((recipient) => ({
      category: schoolHoursCategory,
      event: "school_hours_report",
      recipient,
      schoolHoursReportId: id,
      status: blocked ? "BLOCKED" : "PENDING",
      lastError: blocked,
      destination: `/admin/service-hours/school-reports/${id}`,
    })),
  });
  await tx.schoolHoursSchedule.update({
    where: { id: "program" },
    data: { headReportId: id, lastGenerationError: null },
    select: { id: true },
  });
  await audit(
    tx,
    actorId,
    actorId ? "generate" : "sweep",
    id,
    {
      month,
      revision: report.revision,
      people: result.rows.length,
      recipientCount: config.recipientEmails.length,
      queued,
      predecessorId: config.headReportId,
      reason,
    },
    actorName,
  );
  return {
    reportId: id,
    revision: report.revision,
    queued,
  };
}

const generationAuditDetails = z.object({
  queued: z.number().int().nonnegative(),
});

export async function generateSchoolHours(
  db: DomainDb,
  raw: SchoolHoursGenerateInput,
  actorId: string,
) {
  const input = schoolHoursGenerateInput.parse(raw);
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const generationKey = `manual:${actorId}:${input.requestId}`,
      generationHash = digest(input);
    const old = await tx.schoolHoursReport.findUnique({
      where: { generationKey },
      select: {
        id: true,
        revision: true,
        generationHash: true,
        intendedRecipients: true,
      },
    });
    if (old) {
      if (old.generationHash !== generationHash) throw conflict();
      // The issuance audit commits with the report. Delivery rows can be
      // requeued or otherwise change state after the original receipt.
      const issuance = await tx.auditLog.findFirst({
        where: {
          entity: "SchoolHoursReport",
          entityId: old.id,
          operation: "schoolHours.generate",
          userId: actorId,
        },
        select: { details: true },
      });
      const evidence = generationAuditDetails.safeParse(issuance?.details);
      return {
        reportId: old.id,
        revision: old.revision,
        // Older audit entries omitted this count. Preserve their prior response.
        queued: evidence.success
          ? evidence.data.queued
          : old.intendedRecipients.length,
      };
    }
    if (!(await getFeatures(tx)).SERVICE_HOURS)
      throw invalid("Service hours is turned off.");
    const config = await tx.schoolHoursSchedule.findUnique({
      where: { id: "program" },
      select: {
        enabled: true,
        version: true,
        baselineVersion: true,
        headReportId: true,
        timeZone: true,
        recipientEmails: true,
      },
    });
    if (!config?.enabled)
      throw invalid("Enable school reporting before issuing a report.");
    return createReport(
      tx,
      config,
      input.month,
      generationKey,
      generationHash,
      actorId,
      actorRow.name ?? actorRow.username ?? null,
      input.reason ?? null,
      null,
      input,
    );
  });
}

export async function sweepSchoolHours(db: DomainDb, now = new Date()) {
  const due = await db.schoolHoursSchedule.findUnique({
    where: { id: "program" },
    select: {
      enabled: true,
      nextMonth: true,
      nextDueAt: true,
    },
  });
  if (
    !due?.enabled ||
    !due.nextMonth ||
    !due.nextDueAt ||
    due.nextDueAt > now ||
    !(await getFeatures(db)).SERVICE_HOURS
  ) {
    const nextWakeAt =
      due?.enabled && due.nextDueAt && due.nextDueAt > now
        ? due.nextDueAt
        : null;
    const msUntilDue = nextWakeAt
      ? Math.max(60_000, nextWakeAt.getTime() - now.getTime() - 60_000)
      : 15 * 60_000;
    return {
      generated: false,
      nextCheckDelayMs: Math.min(15 * 60_000, msUntilDue),
      nextWakeAt,
    };
  }
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    await lockEntity(tx, schoolHoursLock);
    const config = await tx.schoolHoursSchedule.findUnique({
      where: { id: "program" },
      select: {
        enabled: true,
        nextMonth: true,
        nextDueAt: true,
        lastGenerationError: true,
        timeZone: true,
        dateOverrides: true,
        headReportId: true,
        version: true,
        baselineVersion: true,
        recipientEmails: true,
      },
    });
    if (
      !config?.enabled ||
      !config.nextMonth ||
      !config.nextDueAt ||
      config.nextDueAt > now ||
      !(await getFeatures(tx)).SERVICE_HOURS
    )
      return { generated: false };
    const existing = await tx.schoolHoursReport.findFirst({
      where: { scheduleId: "program", month: config.nextMonth },
      select: { id: true },
    });
    const result = await preview(tx, config.nextMonth);
    const covered =
      !!existing ||
      (!!result.state.head && result.state.head.month > config.nextMonth);
    if (!covered && result.blockers.length) {
      if (config.lastGenerationError !== result.blockers[0]!.code) {
        await tx.schoolHoursSchedule.update({
          where: { id: "program" },
          data: { lastGenerationError: result.blockers[0]!.code },
          select: { id: true },
        });
        await audit(tx, null, "sweepBlocked", "program", {
          month: config.nextMonth,
          blocker: result.blockers[0]!.code,
        });
      }
      return { generated: false, blocked: result.blockers[0]!.code };
    }
    // A manual later issue has already consumed all source history. Skip this
    // ancestor occurrence rather than trying to revise it or stalling forever.
    const receipt = covered
      ? null
      : await createReport(
          tx,
          config,
          config.nextMonth,
          `automatic:${config.nextMonth}`,
          digest({ month: config.nextMonth }),
          null,
          null,
          null,
          config.nextDueAt,
          undefined,
          result,
        );
    const nextMonth = shiftMonth(config.nextMonth, 1);
    const nextDueAt = schoolHoursDueAt(
      nextMonth,
      config.timeZone,
      config.dateOverrides as Record<string, string>,
    );
    await tx.schoolHoursSchedule.update({
      where: { id: "program" },
      data: {
        nextMonth,
        nextDueAt,
      },
      select: { id: true },
    });
    if (covered)
      await audit(tx, null, "occurrenceSkipped", "program", {
        month: config.nextMonth,
        nextMonth,
        headReportId: config.headReportId,
        reason: "ALREADY_COVERED",
      });
    return { generated: !!receipt, ...receipt, nextWakeAt: nextDueAt };
  });
}
