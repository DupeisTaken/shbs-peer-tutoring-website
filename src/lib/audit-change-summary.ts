import {
  recordedEvidenceDiff,
  type RecordedEvidenceChange,
} from "./recorded-evidence-diff";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !(value instanceof Date)
    ? (value as RecordValue)
    : undefined;
type Side = { present: boolean; value: unknown };

/** A whole added/removed object still needs recursive redaction before another
 * consumer serializes the summary. Retain exact public values and presence. */
function publicValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicValue);
  const object = record(value);
  return object
    ? Object.fromEntries(
        Object.entries(object)
          .filter(([key]) => key !== "undoData")
          .map(([key, item]) => [key, publicValue(item)]),
      )
    : value;
}
export type AuditSummaryComparison = {
  entity?: string;
  position?: number;
  beforeId?: string;
  afterId?: string;
  beforeRecord?: unknown;
  afterRecord?: unknown;
  fields: {
    path: string;
    change: RecordedEvidenceChange;
    before: Side;
    after: Side;
  }[];
};

const CANDIDATE_IDENTITY_TUPLES: ReadonlyArray<readonly string[]> = [
  ["id"],
  ["targetTutorId", "sourceTutorId", "sourceSubjectId", "subjectId"],
  ["tutorId", "sourceSubjectId", "subjectId"],
  ["actionId", "entity", "recordId"],
  ["planId", "pairingId", "tuteeId"],
  ["planId", "pairingId"],
  ["tutorId", "subjectId"],
  ["tuteeId", "tutorId"],
  ["pairingId", "tuteeId"],
  ["sessionId", "tuteeId"],
  ["tutorId", "slotId"],
  ["tuteeId", "slotId"],
  ["roomId", "slotId"],
  ["applicationId", "tutorId"],
  ["announcementId", "userId"],
  ["surveyId", "pairingId"],
  ["sourcePairingId", "targetTermId"],
  ["crewUserId", "windowStart"],
  ["userId", "category"],
  ["sourceTermId", "audience"],
  ["key", "locale"],
  ["entity", "recordId"],
  ["kind", "sourceId"],
  ["userId"],
  ["tuteeId"],
  ["tutorId"],
  ["feature"],
  ["languageCode"],
  ["date"],
  ["email"],
  ["slug"],
];

function recordKeyForFields(
  item: unknown,
  fields: readonly string[],
): string | null {
  const obj = record(item);
  if (!obj) return null;
  const parts: unknown[] = [];
  for (const field of fields) {
    if (!Object.hasOwn(obj, field)) return null;
    const value = obj[field];
    if (
      (typeof value === "string" && value.length > 0) ||
      (typeof value === "number" && Number.isFinite(value)) ||
      typeof value === "boolean"
    ) {
      parts.push(value);
    } else {
      return null;
    }
  }
  return JSON.stringify(parts);
}

type ComparisonPair = {
  position: number | undefined;
  before: unknown;
  after: unknown;
  beforePresent: boolean;
  afterPresent: boolean;
};

/** Pair before/after record arrays by unique identity/primary key when every row on both
 * sides carries one (defense-in-depth against MVCC heap reordering), falling back to
 * positional index matching when no unique identity key is available. */
function pairArrayRecords(
  before: readonly unknown[],
  after: readonly unknown[],
): { pairs: ComparisonPair[]; matchedByIdentity: boolean } {
  if (before.length > 0 || after.length > 0) {
    for (const fields of CANDIDATE_IDENTITY_TUPLES) {
      const beforeKeys: string[] = [];
      const beforeSeen = new Set<string>();
      let valid = true;
      for (const item of before) {
        const key = recordKeyForFields(item, fields);
        if (key === null || beforeSeen.has(key)) {
          valid = false;
          break;
        }
        beforeSeen.add(key);
        beforeKeys.push(key);
      }
      if (!valid) continue;

      const afterEntries: Array<{ key: string; item: unknown }> = [];
      const afterByKey = new Map<string, unknown>();
      for (const item of after) {
        const key = recordKeyForFields(item, fields);
        if (key === null || afterByKey.has(key)) {
          valid = false;
          break;
        }
        afterByKey.set(key, item);
        afterEntries.push({ key, item });
      }
      if (!valid) continue;

      const pairs: ComparisonPair[] = [];
      const matchedAfterKeys = new Set<string>();
      for (let index = 0; index < before.length; index++) {
        const key = beforeKeys[index]!;
        const hasAfter = afterByKey.has(key);
        if (hasAfter) matchedAfterKeys.add(key);
        pairs.push({
          position: index + 1,
          before: before[index],
          after: hasAfter ? afterByKey.get(key) : undefined,
          beforePresent: true,
          afterPresent: hasAfter,
        });
      }
      for (const entry of afterEntries) {
        if (matchedAfterKeys.has(entry.key)) continue;
        pairs.push({
          position: pairs.length + 1,
          before: undefined,
          after: entry.item,
          beforePresent: false,
          afterPresent: true,
        });
      }
      return { pairs, matchedByIdentity: true };
    }
  }
  return {
    matchedByIdentity: false,
    pairs: Array.from(
      { length: Math.max(before.length, after.length) },
      (_, index) => ({
        position: index + 1,
        before: before[index],
        after: after[index],
        beforePresent: index < before.length,
        afterPresent: index < after.length,
      }),
    ),
  };
}

/** Only recorded before/after envelopes are summarized. Arrays match records by unique
 * identity/primary key when present (preventing MVCC reordering artifacts) and fall back
 * to positional index comparison when no unique identity key exists.
 * Counts are diff values, not unique records or a replacement for affectedCount. */
export function auditChangeSummary(details: unknown, fallbackEntity?: string) {
  const root = record(details);
  if (!root) return null;
  // An explicit future version may change envelope semantics. Established
  // unversioned snapshots remain supported through the legacy reader contract.
  if (Object.hasOwn(root, "evidenceVersion") && root.evidenceVersion !== 1)
    return null;
  const paired = (value: RecordValue) =>
    Object.hasOwn(value, "before") || Object.hasOwn(value, "after");
  let batches: RecordValue[];
  if (paired(root)) batches = [root];
  else if (Array.isArray(root.changes)) {
    const entries = root.changes.map(record);
    // A partial summary could conceal an unknown entry. Fall back to the full
    // recorded reader unless every entry belongs to an established envelope.
    if (
      (root.evidenceVersion !== 1 && !entries.length) ||
      !entries.every(
        (value) =>
          value &&
          paired(value) &&
          (root.evidenceVersion === 1 ||
            (typeof value.entity === "string" &&
              typeof value.write === "string")),
      )
    )
      return null;
    batches = entries as RecordValue[];
  } else return null;
  const comparisons: AuditSummaryComparison[] = [];
  const capturedRecords: Pick<
    AuditSummaryComparison,
    "entity" | "beforeRecord" | "afterRecord"
  >[] = [];
  const counts = { added: 0, removed: 0, changed: 0 };
  let positional = false;
  const at = (value: unknown, present: boolean, path: string): Side => {
    for (const encoded of path.split("/").slice(1)) {
      const key = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
      present =
        present &&
        value !== null &&
        typeof value === "object" &&
        Object.hasOwn(value, key);
      value = present ? (value as RecordValue)[key] : undefined;
    }
    return { present, value: publicValue(value) };
  };
  for (const batch of batches) {
    const entity =
      typeof batch.entity === "string"
        ? batch.entity
        : typeof root.entity === "string"
          ? root.entity
          : fallbackEntity;
    const before = batch.before,
      after = batch.after;
    let pairs: ComparisonPair[];
    if (Array.isArray(before) && Array.isArray(after)) {
      const pairedResult = pairArrayRecords(before, after);
      pairs = pairedResult.pairs;
      positional ||= !pairedResult.matchedByIdentity;
    } else {
      pairs = [
        {
          before: batch.before,
          after: batch.after,
          beforePresent: Object.hasOwn(batch, "before"),
          afterPresent: Object.hasOwn(batch, "after"),
          position: undefined,
        },
      ];
    }
    for (const pair of pairs) {
      const fields = [
        ...recordedEvidenceDiff(
          pair.before,
          pair.after,
          pair.beforePresent,
          pair.afterPresent,
        ),
      ].map(([path, change]) => {
        counts[change]++;
        return {
          path,
          change,
          before: at(pair.before, pair.beforePresent, path),
          after: at(pair.after, pair.afterPresent, path),
        };
      });
      const recorded = {
        entity,
        ...(pair.beforePresent
          ? { beforeRecord: publicValue(pair.before) }
          : {}),
        ...(pair.afterPresent ? { afterRecord: publicValue(pair.after) } : {}),
      };
      capturedRecords.push(recorded);
      if (!fields.length) continue;
      const beforeId = record(pair.before)?.id,
        afterId = record(pair.after)?.id;
      comparisons.push({
        position: pair.position,
        fields,
        ...recorded,
        ...(typeof beforeId === "string" ? { beforeId } : {}),
        ...(typeof afterId === "string" ? { afterId } : {}),
      });
    }
  }
  return { comparisons, counts, positional, capturedRecords };
}
