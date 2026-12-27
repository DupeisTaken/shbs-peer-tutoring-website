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
    const ordered = [...group].sort(
      (a, b) =>
        Number(isPrimaryBlockSession(b)) - Number(isPrimaryBlockSession(a)) ||
        compareCodepoints(a.id, b.id),
    );
    const primary = ordered[0]!;
    if (ordered.length === 1) {
      consolidated.push(primary);
      continue;
    }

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
    const aCreated = a.createdAt ? a.createdAt.getTime() : -Infinity;
    const bCreated = b.createdAt ? b.createdAt.getTime() : -Infinity;
    if (aCreated !== bCreated) {
      return bCreated - aCreated;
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

function compareCodepoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Count tutee attendance statuses per tutee across distinct `(session block, tutee)`
 * pairs so a tutee taking multiple subjects in one combined block is counted once
 * while distinct tutees split across pairings in the same block are each counted.
 * Primary session status takes precedence deterministically; if no primary row is
 * present for a pair, the smallest `session.id` wins deterministically.
 */
export function summarizeTuteeBlockAttendance<TStatus extends string>(
  rows: readonly {
    tuteeId: string;
    status: TStatus;
    session: SessionBlockIdentifier;
  }[],
): Map<string, Map<TStatus, number>> {
  const statusByPair = new Map<string, { tuteeId: string; status: TStatus }>();
  const ordered = [...rows].sort(
    (a, b) =>
      Number(isPrimaryBlockSession(b.session)) -
        Number(isPrimaryBlockSession(a.session)) ||
      compareCodepoints(a.session.id, b.session.id),
  );
  for (const row of ordered) {
    const key = `${sessionBlockKey(row.session)}\0${row.tuteeId}`;
    if (!statusByPair.has(key)) {
      statusByPair.set(key, { tuteeId: row.tuteeId, status: row.status });
    }
  }
  const byTutee = new Map<string, Map<TStatus, number>>();
  for (const { tuteeId, status } of statusByPair.values()) {
    let counts = byTutee.get(tuteeId);
    if (!counts) {
      counts = new Map<TStatus, number>();
      byTutee.set(tuteeId, counts);
    }
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return byTutee;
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
  const counts = new Map<TStatus, number>();
  for (const perTutee of summarizeTuteeBlockAttendance(rows).values()) {
    for (const [status, count] of perTutee) {
      counts.set(status, (counts.get(status) ?? 0) + count);
    }
  }
  return counts;
}

export type StudentSessionBlockRow<
  TStatus extends string = string,
  TSession extends SessionBlockIdentifier & {
    date: Date;
    pairing: { subject: string };
  } = SessionBlockIdentifier & {
    date: Date;
    pairing: { subject: string };
  },
> = {
  tuteeId?: string;
  status: TStatus;
  absenceReason?: string | null;
  session: TSession;
};

export type ConsolidatedStudentSessionBlock<
  TStatus extends string = string,
  TSession extends SessionBlockIdentifier & {
    date: Date;
    pairing: { subject: string };
  } = SessionBlockIdentifier & {
    date: Date;
    pairing: { subject: string };
  },
> = {
  blockKey: string;
  sessionIds: string[];
  status: TStatus;
  absenceReason?: string | null;
  session: Omit<TSession, "mergeGroupId"> & {
    pairing: TSession["pairing"] & { subject: string };
  };
};

/**
 * Collapse a student's `SessionTutee` rows sharing a `mergeGroupId` into one entry
 * per teaching block, combining unique subjects and choosing the primary session
 * (or smallest `session.id` if the student only attended sibling session(s)) as the
 * canonical feedback target and status carrier.
 */
export function consolidateStudentSessionBlocks<
  TStatus extends string,
  TSession extends SessionBlockIdentifier & {
    date: Date;
    pairing: { subject: string };
  },
>(
  rows: readonly StudentSessionBlockRow<TStatus, TSession>[],
): ConsolidatedStudentSessionBlock<TStatus, TSession>[] {
  const groups = new Map<
    string,
    StudentSessionBlockRow<TStatus, TSession>[]
  >();
  for (const row of rows) {
    const key = sessionBlockKey(row.session);
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }

  const consolidated: (ConsolidatedStudentSessionBlock<TStatus, TSession> & {
    sortDateMs: number;
  })[] = [];

  for (const [blockKey, group] of groups) {
    const ordered = [...group].sort(
      (a, b) =>
        Number(isPrimaryBlockSession(b.session)) -
          Number(isPrimaryBlockSession(a.session)) ||
        compareCodepoints(a.session.id, b.session.id) ||
        compareCodepoints(a.tuteeId ?? "", b.tuteeId ?? ""),
    );
    const primary = ordered[0]!;
    const subject =
      combineSessionSubjects(ordered.map((row) => row.session.pairing.subject)) ||
      primary.session.pairing.subject;
    const sessionIds: string[] = [];
    const seenSessionIds = new Set<string>();
    let sortDateMs = -Infinity;
    for (const row of ordered) {
      if (!seenSessionIds.has(row.session.id)) {
        seenSessionIds.add(row.session.id);
        sessionIds.push(row.session.id);
      }
      const time = row.session.date.getTime();
      if (time > sortDateMs) sortDateMs = time;
    }

    const { mergeGroupId: _mergeGroupId, ...sessionRest } = primary.session;
    void _mergeGroupId;
    consolidated.push({
      blockKey,
      sessionIds,
      status: primary.status,
      ...(primary.absenceReason !== undefined
        ? { absenceReason: primary.absenceReason }
        : {}),
      session: {
        ...sessionRest,
        pairing: {
          ...primary.session.pairing,
          subject,
        },
      },
      sortDateMs,
    });
  }

  consolidated.sort(
    (a, b) =>
      b.sortDateMs - a.sortDateMs || compareCodepoints(b.blockKey, a.blockKey),
  );

  return consolidated.map(({ sortDateMs: _sortDateMs, ...block }) => block);
}

export function paginateStudentSessionBlocks<
  TStatus extends string,
  TSession extends SessionBlockIdentifier & {
    date: Date;
    pairing: { subject: string };
  },
>(
  rows: readonly StudentSessionBlockRow<TStatus, TSession>[],
  page: number,
  pageSize = 20,
): {
  sessions: ConsolidatedStudentSessionBlock<TStatus, TSession>[];
  sessionsMore: boolean;
} {
  const consolidated = consolidateStudentSessionBlocks(rows);
  const start = Math.max(0, page) * pageSize;
  const slice = consolidated.slice(start, start + pageSize + 1);
  return {
    sessions: slice.slice(0, pageSize),
    sessionsMore: slice.length > pageSize,
  };
}

export type BlockFeedbackRecord = {
  id: string;
  sessionId: string;
  updatedAt?: Date;
};

/**
 * Pick the canonical feedback entry for a consolidated block across all sibling
 * `sessionId`s: newest `updatedAt` wins, breaking ties in favor of the canonical
 * `sessionId`, then smallest `id`.
 */
export function selectBlockFeedback<T extends BlockFeedbackRecord>(
  canonicalSessionId: string,
  blockSessionIds: readonly string[],
  feedbackRows: readonly T[],
): T | null {
  const idSet = new Set(blockSessionIds);
  let best: T | null = null;
  for (const row of feedbackRows) {
    if (!idSet.has(row.sessionId)) continue;
    if (!best) {
      best = row;
      continue;
    }
    const timeDiff =
      (row.updatedAt?.getTime() ?? 0) - (best.updatedAt?.getTime() ?? 0);
    if (timeDiff > 0) {
      best = row;
    } else if (timeDiff === 0) {
      const rowCanonical = row.sessionId === canonicalSessionId ? 1 : 0;
      const bestCanonical = best.sessionId === canonicalSessionId ? 1 : 0;
      if (
        rowCanonical > bestCanonical ||
        (rowCanonical === bestCanonical && compareCodepoints(row.id, best.id) < 0)
      ) {
        best = row;
      }
    }
  }
  return best;
}
