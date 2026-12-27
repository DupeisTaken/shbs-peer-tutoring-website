import { sumServiceHours } from "~/lib/service-hours";
import type { DomainDb } from "./transactions";

/**
 * Default and maximum row cap per collection in `admin.periodReport` detailed/full
 * sections. Keeps report payloads bounded while headline summary aggregates remain
 * exact via database-side `COUNT`/`GROUP BY`/SQL aggregation.
 */
export const PERIOD_REPORT_MAX_ROWS = 1000;

/**
 * Hard bound on `User.mergedIntoId` retirement chain traversal hops when folding
 * historical crew patrol tallies onto surviving accounts.
 */
export const MAX_RETIREMENT_CHAIN_HOPS = 16;

export type BoundedPage<T> = {
  items: T[];
  truncated: boolean;
};

/**
 * Slice a `take: limit + 1` query result to at most `limit` rows and flag whether
 * additional rows existed beyond the cap.
 */
export function sliceBoundedRows<T>(
  rows: readonly T[],
  limit: number,
): BoundedPage<T> {
  const safeLimit = Math.max(0, Math.floor(limit));
  const truncated = rows.length > safeLimit;
  return {
    items: truncated ? rows.slice(0, safeLimit) : [...rows],
    truncated,
  };
}

export type PeriodReportSectionTruncation = {
  sessions: boolean;
  cards: boolean;
  meetings: boolean;
  adjustments: boolean;
  flags: boolean;
  applications: boolean;
  signups: boolean;
  removals: boolean;
  statusRequests: boolean;
};

export type PeriodReportTruncation = {
  limit: number;
  truncated: boolean;
  sections: PeriodReportSectionTruncation;
};

export const EMPTY_SECTION_TRUNCATION: PeriodReportSectionTruncation = {
  sessions: false,
  cards: false,
  meetings: false,
  adjustments: false,
  flags: false,
  applications: false,
  signups: false,
  removals: false,
  statusRequests: false,
};

export function buildPeriodReportTruncation(
  limit: number,
  sections: Partial<PeriodReportSectionTruncation> = {},
): PeriodReportTruncation {
  const normalized: PeriodReportSectionTruncation = {
    ...EMPTY_SECTION_TRUNCATION,
    ...sections,
  };
  return {
    limit,
    truncated: Object.values(normalized).some(Boolean),
    sections: normalized,
  };
}

export type CrewUserNode = {
  id: string;
  name: string | null;
  username: string | null;
  mergedIntoId: string | null;
  recoveryVoidedAt?: Date | null;
};

export type PatrolAggRow = {
  crewUserId: string;
  _count: { _all: number };
  _sum: { hours: number | null };
};

export type CrewStatRow = {
  userId: string;
  member: string;
  patrols: number;
  hours: number;
};

/**
 * Resolve a crew patrol author's `User.mergedIntoId` retirement chain to its
 * surviving non-voided canonical user ID.
 *
 * Cycle-safe, hop-bounded, and recovery-void-aware:
 * - Never traverses out of or into a `recoveryVoidedAt` account.
 * - On cycles, dangling targets, voided targets, or excessive chain depth, falls
 *   back to `startUserId` so historical patrols are never dropped or misattributed.
 */
export function resolveCanonicalCrewUserId(
  startUserId: string,
  usersById: ReadonlyMap<string, CrewUserNode>,
  maxHops = MAX_RETIREMENT_CHAIN_HOPS,
): string {
  const start = usersById.get(startUserId);
  if (!start || start.recoveryVoidedAt || !start.mergedIntoId) {
    return startUserId;
  }

  const visited = new Set<string>([startUserId]);
  let current = start;
  let hops = 0;

  while (current.mergedIntoId) {
    if (hops >= maxHops) return startUserId;
    const nextId = current.mergedIntoId;
    if (visited.has(nextId)) return startUserId;
    const next = usersById.get(nextId);
    if (!next || next.recoveryVoidedAt) return startUserId;
    visited.add(nextId);
    current = next;
    hops += 1;
  }

  return current.id;
}

/**
 * Fold per-login patrol aggregates across `User.mergedIntoId` chains so a
 * consolidated crew member appears as a single aggregated row in `crewStats`.
 */
export function foldCrewStats(
  patrolAgg: readonly PatrolAggRow[],
  usersById: ReadonlyMap<string, CrewUserNode>,
  maxHops = MAX_RETIREMENT_CHAIN_HOPS,
): CrewStatRow[] {
  const byCanonical = new Map<string, { patrols: number; hours: number[] }>();
  for (const row of patrolAgg) {
    const canonicalId = resolveCanonicalCrewUserId(
      row.crewUserId,
      usersById,
      maxHops,
    );
    let totals = byCanonical.get(canonicalId);
    if (!totals) {
      totals = { patrols: 0, hours: [] };
      byCanonical.set(canonicalId, totals);
    }
    totals.patrols += row._count._all;
    totals.hours.push(row._sum.hours ?? 0);
  }

  return [...byCanonical.entries()]
    .map(([userId, totals]) => {
      const user = usersById.get(userId);
      return {
        userId,
        member: user?.name ?? user?.username ?? "?",
        patrols: totals.patrols,
        hours: sumServiceHours(totals.hours),
      };
    })
    .sort(
      (a, b) =>
        b.patrols - a.patrols ||
        a.member.localeCompare(b.member) ||
        a.userId.localeCompare(b.userId),
    );
}

/**
 * Iteratively load crew users and their `mergedIntoId` ancestors up to `maxHops`
 * without N+1 queries or unbounded recursion. Each user ID is queried at most once.
 */
export async function loadCrewUsersWithMergeChains(
  db: Pick<DomainDb, "user">,
  initialUserIds: readonly string[],
  maxHops = MAX_RETIREMENT_CHAIN_HOPS,
): Promise<Map<string, CrewUserNode>> {
  const usersById = new Map<string, CrewUserNode>();
  const queried = new Set<string>();
  let frontier = [...new Set(initialUserIds)];

  for (let hop = 0; frontier.length > 0 && hop <= maxHops; hop++) {
    for (const id of frontier) queried.add(id);
    const rows = await db.user.findMany({
      where: { id: { in: frontier } },
      select: {
        id: true,
        name: true,
        username: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });

    const nextFrontier: string[] = [];
    for (const row of rows) {
      usersById.set(row.id, {
        id: row.id,
        name: row.name,
        username: row.username,
        mergedIntoId: row.mergedIntoId ?? null,
        recoveryVoidedAt: row.recoveryVoidedAt ?? null,
      });
    }
    for (const row of rows) {
      if (
        !row.recoveryVoidedAt &&
        row.mergedIntoId &&
        !queried.has(row.mergedIntoId)
      ) {
        nextFrontier.push(row.mergedIntoId);
      }
    }
    frontier = [...new Set(nextFrontier)];
  }

  return usersById;
}
