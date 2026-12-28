import { getProgramTimeZone } from "../program/time-zone";
import { lockEntity, type DomainDb } from "../transactions";
import {
  schoolHoursBaselineInput,
  schoolHoursReconcileAccountMappingInput,
  type SchoolHoursBaselineInput,
  type SchoolHoursReconcileAccountMappingInput,
} from "../school-hours-input";
import {
  mergeSchoolHoursOpeningPeople,
  normalizeSchoolHoursAccountKey,
  resolveSchoolHoursPersonBeneficiary,
  type SchoolHoursAccountKeyReconciliation,
} from "./accounting";
import {
  actor,
  audit,
  compareSourceKeys,
  conflict,
  fence,
  invalid,
  parseBaseline,
  schoolHoursLock,
  snapshotTransaction,
  type Person,
} from "./shared";
import { accounting } from "./state";

export async function schoolHoursBaselinePreview(db: DomainDb) {
  return snapshotTransaction(db, async (tx) => {
    const result = await accounting(tx, { includeSources: false });
    return {
      contentHash: result.contentHash,
      baselineVersion: result.config?.baselineVersion ?? 0,
      headReportId: result.head?.id ?? null,
      participants: result.participants,
      blockers: result.blockers,
      archivedSourceCount: result.current.archivedSourceCount,
    };
  });
}

export async function reviewSchoolHoursBaseline(
  db: DomainDb,
  raw: SchoolHoursBaselineInput,
  actorId: string,
) {
  const input = schoolHoursBaselineInput.parse(raw);
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const result = await accounting(tx, { includeSources: true });
    if (
      result.contentHash !== input.expectedContentHash ||
      (result.config?.baselineVersion ?? 0) !== input.expectedBaselineVersion
    )
      throw conflict();
    const opening = parseBaseline(result.config?.openingBaseline);
    const reviewedPeople: Person[] = [];
    for (const row of input.participants) {
      const live = result.current.people.get(row.beneficiaryId);
      if (!live)
        throw invalid(
          "The participant is no longer present in the reviewed sources.",
        );
      if (result.head && result.committedBeneficiaryIds.has(row.beneficiaryId))
        throw invalid(
          "Committed balances cannot be overwritten. Correct source records and issue an incremental correction.",
        );
      reviewedPeople.push({
        beneficiaryId: row.beneficiaryId,
        schoolAccountKey: row.schoolAccountKey,
        components: {
          earned: row.earned,
          extras: row.extras,
          deductions: row.deductions,
          crew: row.crew,
        },
        carryHours: "0",
        provenanceUserIds: live.provenanceUserIds,
        provenanceTutorIds: live.provenanceTutorIds,
      });
    }
    const mergedOpening = mergeSchoolHoursOpeningPeople({
      existingPeople: opening.people,
      reviewedPeople,
      resolveBeneficiary: result.current.resolve,
    });
    opening.people = mergedOpening.people;
    const reviewed = new Set(
      input.participants.map((row) => row.beneficiaryId),
    );
    const mappings = opening.people
      .filter((row) => !result.consumedOpeningIds.has(row.beneficiaryId))
      .map((row) => normalizeSchoolHoursAccountKey(row.schoolAccountKey));
    const retainedPreviousKeys = new Set<string>();
    for (const person of result.previous.values()) {
      if (reviewed.has(person.beneficiaryId)) continue;
      retainedPreviousKeys.add(
        normalizeSchoolHoursAccountKey(person.schoolAccountKey),
      );
      for (const rawKey of result.observedKeysByBeneficiary.get(
        person.beneficiaryId,
      ) ?? []) {
        retainedPreviousKeys.add(rawKey);
      }
    }
    if (
      new Set(mappings).size !== mappings.length ||
      reviewedPeople.some((person) =>
        retainedPreviousKeys.has(
          normalizeSchoolHoursAccountKey(person.schoolAccountKey),
        ),
      )
    )
      throw invalid(
        "Each independent participant needs a distinct school identifier.",
      );
    const headReportId = result.head?.id ?? null;
    const retainedReconciliations = (
      opening.accountKeyReconciliations ?? []
    ).filter(
      (entry) =>
        entry.headReportId === headReportId &&
        !reviewed.has(entry.beneficiaryId),
    );
    if (retainedReconciliations.length) {
      opening.accountKeyReconciliations = retainedReconciliations;
    } else {
      delete opening.accountKeyReconciliations;
    }
    // A partial review anchors only its selected people. Preserve everyone
    // else's reviewed ownership evidence rather than adopting a background read.
    opening.sources = [
      ...opening.sources.filter(
        (source) =>
          !reviewed.has(
            result.current.resolve(source.beneficiaryId) ??
              source.beneficiaryId,
          ) && !mergedOpening.supersededOpeningIds.has(source.beneficiaryId),
      ),
      ...result.current.sources.filter((source) =>
        reviewed.has(source.beneficiaryId),
      ),
    ].sort((left, right) => compareSourceKeys(left.key, right.key));
    const baselineVersion = input.expectedBaselineVersion + 1;
    await tx.schoolHoursSchedule.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        timeZone: await getProgramTimeZone(tx),
        openingBaseline: opening,
        baselineVersion,
        openingReviewedAt: new Date(),
      },
      update: {
        openingBaseline: opening,
        baselineVersion,
        openingReviewedAt: new Date(),
      },
      select: { id: true },
    });
    await audit(
      tx,
      actorId,
      "reviewBaseline",
      "program",
      {
        baselineVersion,
        participants: input.participants.length,
        reason: input.reason,
      },
      actorRow.name ?? actorRow.username ?? null,
    );
    return { baselineVersion };
  });
}

/** Audited Admin/Head reconciliation for a merged beneficiary whose committed
 * and/or unconsumed opening entries hold distinct schoolAccountKeys. Preserves
 * all committed balances, carries, and historical SchoolHoursReport snapshots
 * while pinning the chosen canonical key to the current headReportId and exact
 * sorted set of conflicting keys. */
export async function reconcileSchoolHoursAccountMapping(
  db: DomainDb,
  raw: SchoolHoursReconcileAccountMappingInput,
  actorId: string,
) {
  const input = schoolHoursReconcileAccountMappingInput.parse(raw);
  return snapshotTransaction(db, async (tx) => {
    await fence(tx);
    const actorRow = await actor(tx, actorId);
    await lockEntity(tx, schoolHoursLock);
    const result = await accounting(tx, { includeSources: false });
    if (
      result.contentHash !== input.expectedContentHash ||
      (result.config?.baselineVersion ?? 0) !== input.expectedBaselineVersion
    )
      throw conflict();
    const observedKeys =
      result.observedKeysByBeneficiary.get(input.beneficiaryId) ?? [];
    if (observedKeys.length <= 1)
      throw invalid(
        "This participant does not have a conflicting school account mapping to reconcile.",
      );
    const canonicalKey = normalizeSchoolHoursAccountKey(input.schoolAccountKey);
    const hasActiveConflict = result.conflictingKeysByBeneficiary.has(
      input.beneficiaryId,
    );
    const currentEffectiveKey = result.previous.get(
      input.beneficiaryId,
    )?.schoolAccountKey;
    if (!hasActiveConflict && currentEffectiveKey === canonicalKey)
      throw invalid(
        "This participant's school account mapping is already reconciled to that identifier.",
      );
    for (const [otherId, otherPerson] of result.previous.entries()) {
      if (otherId === input.beneficiaryId) continue;
      if (
        normalizeSchoolHoursAccountKey(otherPerson.schoolAccountKey) ===
          canonicalKey ||
        (result.observedKeysByBeneficiary.get(otherId) ?? []).includes(
          canonicalKey,
        )
      )
        throw invalid(
          "Each independent participant needs a distinct school identifier.",
        );
    }
    const activePriorPeople = [
      ...result.committed.people,
      ...result.opening.people.filter(
        (person) => !result.consumedOpeningIds.has(person.beneficiaryId),
      ),
    ];
    for (const person of activePriorPeople) {
      const resolvedId = resolveSchoolHoursPersonBeneficiary(
        person,
        result.current.resolve,
      );
      if (resolvedId === input.beneficiaryId) continue;
      if (
        normalizeSchoolHoursAccountKey(person.schoolAccountKey) === canonicalKey
      )
        throw invalid(
          "Each independent participant needs a distinct school identifier.",
        );
    }
    const opening = parseBaseline(result.config?.openingBaseline);
    const headReportId = result.head?.id ?? null;
    const nextReconciliations: SchoolHoursAccountKeyReconciliation[] = [
      ...(opening.accountKeyReconciliations ?? []).filter(
        (entry) =>
          entry.headReportId === headReportId &&
          entry.beneficiaryId !== input.beneficiaryId &&
          (result.observedKeysByBeneficiary.get(entry.beneficiaryId)?.length ??
            0) > 1,
      ),
      {
        beneficiaryId: input.beneficiaryId,
        canonicalKey,
        reconciledKeys: observedKeys,
        headReportId,
        reconciledById: actorId,
        reconciledAt: new Date().toISOString(),
        reason: input.reason,
      },
    ].sort((a, b) => compareSourceKeys(a.beneficiaryId, b.beneficiaryId));
    opening.accountKeyReconciliations = nextReconciliations;
    const baselineVersion = input.expectedBaselineVersion + 1;
    await tx.schoolHoursSchedule.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        timeZone: await getProgramTimeZone(tx),
        openingBaseline: opening,
        baselineVersion,
      },
      update: {
        openingBaseline: opening,
        baselineVersion,
      },
      select: { id: true },
    });
    await audit(
      tx,
      actorId,
      "reconcileAccountMapping",
      "program",
      {
        baselineVersion,
        headReportId,
        beneficiaryId: input.beneficiaryId,
        canonicalKey,
        reconciledKeys: observedKeys,
        reason: input.reason,
      },
      actorRow.name ?? actorRow.username ?? null,
    );
    return { baselineVersion };
  });
}
