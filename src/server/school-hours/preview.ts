import { APP_TITLE } from "~/server/branding";
import { programDateTimeInput } from "~/lib/program-time";
import { getProgramTimeZone } from "../program/time-zone";
import { emailOrigin } from "../email/urls";
import type { DomainDb } from "../transactions";
import {
  schoolHoursSnapshotSchema,
  type SchoolHoursSnapshot,
} from "../school-hours-input";
import { shiftMonth } from "../school-hours-time";
import { schoolHoursEmailCopy } from "../school-hours-email";
import { quantizeSchoolHours } from "../school-hours-posting";
import { sumSchoolHoursPreviousMonthAmount } from "./accounting";
import {
  digest,
  keys,
  minus,
  schoolHoursConfig,
  snapshotTransaction,
  sum,
  zero,
} from "./shared";
import { accounting } from "./state";

export async function preview(
  db: DomainDb,
  month: string,
  options?: { includeSources?: boolean },
) {
  const state = await accounting(db, options);
  const config = schoolHoursConfig(state.config, await getProgramTimeZone(db));
  const headSnapshot = state.head
    ? schoolHoursSnapshotSchema.parse(state.head.snapshot)
    : null;
  const sameMonth = state.head?.month === month;
  const priorEditions = sameMonth
    ? (
        await db.schoolHoursReport.findMany({
          where: {
            scheduleId: "program",
            month,
            revision: { lte: state.head!.revision },
          },
          orderBy: { revision: "asc" },
          select: { revision: true, snapshot: true },
        })
      ).map((edition) => ({
        revision: edition.revision,
        snapshot: schoolHoursSnapshotSchema.parse(edition.snapshot),
      }))
    : [];
  const blockers = [...state.blockers];
  if (!config.openingReviewedAt)
    blockers.push({
      code: "OPENING_NOT_REVIEWED",
      message: "Review the opening balances before the first school issue.",
    });
  if (state.head && month < state.head.month)
    blockers.push({
      code: "ANCESTOR_MONTH",
      message:
        "An older issue cannot replace a later committed balance. Include corrections in the next issue.",
    });
  if (month > programDateTimeInput(new Date(), config.timeZone).slice(0, 7))
    blockers.push({
      code: "FUTURE_MONTH",
      message: "Future report occurrences cannot be issued yet.",
    });

  // Pre-index headSnapshot.rows and each prior edition by resolved beneficiary
  // in O(P * E) so per-participant assembly is O(1) instead of O(P^2 * E).
  type HeadSnapshotRow = SchoolHoursSnapshot["rows"][number];
  const headRowByDirectId = new Map<string, HeadSnapshotRow>();
  const headRowByResolvedId = new Map<string, HeadSnapshotRow>();
  const headRowsByResolvedId = new Map<string, HeadSnapshotRow[]>();
  if (headSnapshot) {
    for (const row of headSnapshot.rows) {
      if (!headRowByDirectId.has(row.beneficiaryId)) {
        headRowByDirectId.set(row.beneficiaryId, row);
      }
      const resolved = state.current.resolve(row.beneficiaryId);
      if (!resolved) continue;
      if (!headRowByResolvedId.has(resolved)) {
        headRowByResolvedId.set(resolved, row);
      }
      let list = headRowsByResolvedId.get(resolved);
      if (!list) {
        list = [];
        headRowsByResolvedId.set(resolved, list);
      }
      list.push(row);
    }
  }
  const priorEditionAmounts = priorEditions.map((edition) => {
    const byBeneficiary = new Map<string, number[]>();
    for (const row of edition.snapshot.rows) {
      const resolved = state.current.resolve(row.beneficiaryId);
      if (!resolved) continue;
      let amounts = byBeneficiary.get(resolved);
      if (!amounts) {
        amounts = [];
        byBeneficiary.set(resolved, amounts);
      }
      amounts.push(row.monthAmount);
    }
    return { revision: edition.revision, byBeneficiary };
  });

  const rows = state.participants.map((participant) => {
    const live = state.current.people.get(participant.beneficiaryId);
    const frozenName = (
      headRowByDirectId.get(participant.beneficiaryId) ??
      headRowByResolvedId.get(participant.beneficiaryId)
    )?.nameParts;
    const previous = participant.alreadyReported ?? zero(),
      current = participant.current;
    const change = {
      earned: minus(current.earned, previous.earned),
      extras: minus(current.extras, previous.extras),
      deductions: minus(current.deductions, previous.deductions),
      crew: minus(current.crew, previous.crew),
    };
    const tutoringChange = sum(
        change.earned,
        change.extras,
        -change.deductions,
      ),
      crewChange = change.crew;
    // The source baseline advances in full, but only positive whole tenths are posted.
    // The signed remainder travels with this person's baseline, even across
    // months and ownership retirement. Preview and mail retries never consume it.
    const { hoursToAdd, carryOutHours } = quantizeSchoolHours(
      sum(tutoringChange, crewChange),
      participant.carryHours,
    );
    const oldRow = headRowsByResolvedId.get(participant.beneficiaryId);
    const oldMonth = oldRow?.length
      ? sum(...oldRow.map((row) => row.monthAmount))
      : null;
    const previousMonthAmount = sameMonth
      ? sumSchoolHoursPreviousMonthAmount(oldRow)
      : state.head?.month === shiftMonth(month, -1)
        ? oldMonth
        : null;
    const monthAmount = sameMonth ? sum(oldMonth ?? 0, hoursToAdd) : hoursToAdd;
    // School recipients may have applied an older edition and missed an email.
    // Freeze a correction from every prior edition; choosing a row is a school
    // ledger decision, never another advance of our financial baseline.
    const editionCorrections = priorEditionAmounts.map((edition) => {
      const amounts = edition.byBeneficiary.get(participant.beneficiaryId);
      const amount = amounts?.length ? sum(...amounts) : 0;
      return {
        revision: edition.revision,
        monthAmount: amount,
        correctionToCurrent: minus(monthAmount, amount),
      };
    });
    return {
      beneficiaryId: participant.beneficiaryId,
      exportName: participant.exportName,
      schoolAccountKey: participant.schoolAccountKey ?? "",
      nameParts: live?.nameParts ??
        frozenName ?? {
          firstName: null,
          lastName: null,
          preferredName: null,
          alternativeNames: null,
          legacyName: participant.exportName,
          confirmed: false,
        },
      current,
      previous,
      change,
      tutoringChange,
      crewChange,
      hoursToAdd,
      carryInHours: participant.carryHours,
      carryOutHours,
      monthAmount,
      previousEditionAmount: sameMonth ? oldMonth : null,
      previousMonthAmount,
      monthComparison:
        previousMonthAmount == null
          ? null
          : minus(monthAmount, previousMonthAmount),
      unchanged: keys.every((key) => change[key] === 0) && hoursToAdd === 0,
      priorEditions: editionCorrections,
    };
  });
  const totals = {
    people: rows.length,
    tutoringChange: 0,
    crewChange: 0,
    hoursToAdd: 0,
    monthAmount: 0,
  };
  for (const row of rows) {
    totals.tutoringChange = sum(totals.tutoringChange, row.tutoringChange);
    totals.crewChange = sum(totals.crewChange, row.crewChange);
    totals.hoursToAdd = sum(totals.hoursToAdd, row.hoursToAdd);
    totals.monthAmount = sum(totals.monthAmount, row.monthAmount);
  }
  const snapshot: SchoolHoursSnapshot = {
    schemaVersion: 1,
    postingPolicy: "TENTH_HOUR_CARRY_NONNEGATIVE",
    month,
    revision: sameMonth ? state.head!.revision + 1 : 1,
    generatedAt: new Date().toISOString(),
    timeZone: config.timeZone,
    predecessorId: state.head?.id ?? null,
    supersedesId: sameMonth ? state.head!.id : null,
    rows,
    totals,
    includeStatistics: config.includeStatistics,
  };
  const contentHash = digest({
    configVersion: config.version,
    baselineVersion: config.baselineVersion,
    recipients: config.recipientEmails,
    snapshot: { ...snapshot, generatedAt: null },
    sourcesDigest: state.current.sourcesDigest,
    archivedSourcesDigest: state.current.archivedSourcesDigest,
    blockers,
  });
  return {
    ...snapshot,
    generatedAt: new Date(snapshot.generatedAt),
    configVersion: config.version,
    baselineVersion: config.baselineVersion,
    expectedHeadId: state.head?.id ?? null,
    contentHash,
    blockers,
    email: schoolHoursEmailCopy({
      brand: APP_TITLE,
      iconUrl: previewSchoolHoursIconUrl(),
      report: snapshot,
      reportUrl: "#school-report-preview",
      preview: true,
    }),
    state,
    snapshot,
  };
}

/** Resolve an email icon URL for preview mode without failing when production
 * lacks an HTTPS AUTH_URL (actual email delivery still enforces `emailOrigin()`). */
export function previewSchoolHoursIconUrl(): string | undefined {
  try {
    return `${emailOrigin()}/icon.png`;
  } catch {
    return undefined;
  }
}

export async function previewSchoolHours(db: DomainDb, month: string) {
  return snapshotTransaction(db, async (tx) => {
    const result = await preview(tx, month, { includeSources: false });
    return {
      ...result.snapshot,
      generatedAt: result.generatedAt,
      configVersion: result.configVersion,
      baselineVersion: result.baselineVersion,
      expectedHeadId: result.expectedHeadId,
      contentHash: result.contentHash,
      blockers: result.blockers,
      email: result.email,
      archivedSourceCount: result.state.current.archivedSourceCount,
    };
  });
}
