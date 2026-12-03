/**
 * Helpers for consolidating combined tutoring session rows (`Session.mergeGroupId`).
 *
 * When a tutor records attendance for a combined pairing group (either multiple subjects
 * or one subject split across multiple pairings), `submitAttendance` stores one `Session`
 * row per pairing linked by `mergeGroupId = primary.id`. The primary row holds the block's
 * credited service hours (`shCount`, `shFactor`) and each row stores the `SessionTutee`
 * entries for its own pairing.
 *
 * Read surfaces (attendance submissions, dashboards, tutor history, reports and summaries)
 * consolidate each `mergeGroupId` block into one teaching session with combined unique
 * subjects and unique tutees, while leaving underlying rows intact for corrections,
 * approvals, flags and recovery.
 */

export type SessionBlockIdentifier = {
  id: string;
  mergeGroupId?: string | null;
};

export type SessionBlockRow = SessionBlockIdentifier & {
  date: Date;
  createdAt?: Date;
  shCount: number;
  pairing?: { subject: string } | null;
  tutees?: readonly { tuteeId: string }[];
};

export function sessionBlockKey(row: SessionBlockIdentifier): string {
  return row.mergeGroupId ?? row.id;
}

export function isPrimaryBlockSession(row: SessionBlockIdentifier): boolean {
  return row.mergeGroupId == null || row.mergeGroupId === row.id;
}

export function combineSessionSubjects(
  subjects: readonly (string | null | undefined)[],
): string {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of subjects) {
    const trimmed = raw?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique.join(" + ");
}

/**
 * Collapse sibling `Session` rows sharing a `mergeGroupId` into a single block entry
 * keyed by the primary row, combining unique subjects and unique tutees across the block.
 */
export function consolidateSessionBlocks<T extends SessionBlockRow>(
  rows: readonly T[],
): T[] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = sessionBlockKey(row);
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }

  const consolidated: T[] = [];
  for (const group of groups.values()) {
    const primary = group.find(isPrimaryBlockSession) ?? group[0]!;
    if (group.length === 1) {
      consolidated.push(primary);
      continue;
    }

    const ordered = [
      primary,
      ...group.filter((row) => row.id !== primary.id),
    ];
    const shCount = ordered.reduce((sum, row) => sum + row.shCount, 0);

    const next: Record<string, unknown> = {
      ...primary,
      shCount,
    };

    if (primary.pairing) {
      const subject = combineSessionSubjects(
        ordered.map((row) => row.pairing?.subject),
      );
      next.pairing = {
        ...primary.pairing,
        subject: subject || primary.pairing.subject,
      };
    }

    if (Array.isArray(primary.tutees)) {
      const seenTutees = new Set<string>();
      const mergedTutees: { tuteeId: string }[] = [];
      for (const row of ordered) {
        for (const entry of row.tutees ?? []) {
          if (seenTutees.has(entry.tuteeId)) continue;
          seenTutees.add(entry.tuteeId);
          mergedTutees.push(entry);
        }
      }
      next.tutees = mergedTutees;
    }

    consolidated.push(next as T);
  }

  consolidated.sort((a, b) => {
    const dateDiff = b.date.getTime() - a.date.getTime();
    if (dateDiff !== 0) return dateDiff;
    if (a.createdAt && b.createdAt) {
      const createdDiff = b.createdAt.getTime() - a.createdAt.getTime();
      if (createdDiff !== 0) return createdDiff;
    }
    return a.id.localeCompare(b.id);
  });

  return consolidated;
}

/**
 * Aggregate per-tutor distinct session block counts and earned hours so merged sibling
 * rows never inflate a tutor's session count.
 */
export function summarizeTutorSessionBlocks(
  rows: readonly (SessionBlockIdentifier & {
    tutorId: string;
    shCount: number;
  })[],
): Map<string, { sessions: number; earned: number }> {
  const blocksByTutor = new Map<string, Set<string>>();
  const earnedByTutor = new Map<string, number>();

  for (const row of rows) {
    let blocks = blocksByTutor.get(row.tutorId);
    if (!blocks) {
      blocks = new Set<string>();
      blocksByTutor.set(row.tutorId, blocks);
    }
    blocks.add(sessionBlockKey(row));
    earnedByTutor.set(
      row.tutorId,
      (earnedByTutor.get(row.tutorId) ?? 0) + row.shCount,
    );
  }

  const result = new Map<string, { sessions: number; earned: number }>();
  for (const [tutorId, blocks] of blocksByTutor) {
    result.set(tutorId, {
      sessions: blocks.size,
      earned: earnedByTutor.get(tutorId) ?? 0,
    });
  }
  return result;
}

/**
 * Count tutee attendance statuses per distinct `(session block, tutee)` pair so a tutee
 * taking multiple subjects in one combined block is counted once for that session while
 * distinct tutees split across pairings in the same block are each counted.
 */
export function summarizeBlockAttendance<TStatus extends string>(
  rows: readonly {
    tuteeId: string;
    status: TStatus;
    session: SessionBlockIdentifier;
  }[],
): Map<TStatus, number> {
  const statusByPair = new Map<string, TStatus>();
  // Process primary rows first so primary status takes precedence deterministically.
  const ordered = [...rows].sort(
    (a, b) =>
      Number(isPrimaryBlockSession(b.session)) -
      Number(isPrimaryBlockSession(a.session)),
  );
  for (const row of ordered) {
    const key = `${sessionBlockKey(row.session)}:${row.tuteeId}`;
    if (!statusByPair.has(key)) {
      statusByPair.set(key, row.status);
    }
  }
  const counts = new Map<TStatus, number>();
  for (const status of statusByPair.values()) {
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return counts;
}
