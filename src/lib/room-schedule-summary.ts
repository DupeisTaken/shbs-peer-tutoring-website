import { minToHm } from "./time";

export type RoomBlockSummaryInput = {
  id: string;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  reason: string | null;
};

export type RoomCatalogSlotInput = {
  id: string;
  label: string;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  active: boolean;
};

export type RoomSummaryInput = {
  id: string;
  name: string;
  restrictToAllowedSlots?: boolean;
  allowedSlots?: readonly { slotId: string }[];
  unavailabilities: readonly RoomBlockSummaryInput[];
};

export type RoomSlotStatus = {
  slot: RoomCatalogSlotInput;
  blockers: RoomBlockSummaryInput[];
  reasons: string[];
  blocked: boolean;
  allowed: boolean;
  effectiveOpen: boolean;
};

export type RoomReasonBlockGroup<T extends RoomBlockSummaryInput = RoomBlockSummaryInput> = {
  key: string;
  reason: string | null;
  blocks: T[];
  /** Number of rooms sharing every period in this group, or 0 when room-specific/mixed. */
  sharedRoomCount: number;
};

export type RoomDayBlockGroup<T extends RoomBlockSummaryInput = RoomBlockSummaryInput> = {
  dayOfWeek: number;
  blocks: T[];
};

export type SharedRoomRuleSpan = {
  key: string;
  startMin: number;
  endMin: number;
  daysOfWeek: number[];
  blockIds: string[];
};

export type SharedRoomRule = {
  key: string;
  reason: string | null;
  roomIds: string[];
  roomNames: string[];
  allRooms: boolean;
  periods: { dayOfWeek: number; startMin: number; endMin: number }[];
  spans: SharedRoomRuleSpan[];
  blockIds: string[];
};

export function normalizeBlockReason(reason: string | null | undefined): string {
  return (reason ?? "").trim();
}

export function blockOverlapsSlot(
  block: Pick<RoomBlockSummaryInput, "dayOfWeek" | "startMin" | "endMin">,
  slot: Pick<RoomCatalogSlotInput, "dayOfWeek" | "startMin" | "endMin">,
): boolean {
  return (
    block.dayOfWeek === slot.dayOfWeek &&
    block.startMin < block.endMin &&
    slot.startMin < slot.endMin &&
    block.startMin < slot.endMin &&
    block.endMin > slot.startMin
  );
}

export function slotBlockingPeriods<T extends RoomBlockSummaryInput>(
  slot: Pick<RoomCatalogSlotInput, "dayOfWeek" | "startMin" | "endMin">,
  unavailabilities: readonly T[],
): T[] {
  return unavailabilities
    .filter((block) => blockOverlapsSlot(block, slot))
    .sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin || a.id.localeCompare(b.id));
}

export function slotBlockingReasons(
  blockers: readonly Pick<RoomBlockSummaryInput, "reason">[],
): string[] {
  const seen = new Set<string>();
  const reasons: string[] = [];
  for (const block of blockers) {
    const clean = normalizeBlockReason(block.reason);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      reasons.push(clean);
    }
  }
  return reasons;
}

export function summarizeRoomCatalogSlots(
  room: Pick<RoomSummaryInput, "restrictToAllowedSlots" | "allowedSlots" | "unavailabilities">,
  slots: readonly RoomCatalogSlotInput[],
  override?: { restrictToAllowedSlots: boolean; allowedSlotIds: readonly string[] },
): {
  visibleSlots: RoomSlotStatus[];
  activeTotal: number;
  openCount: number;
  blockedCount: number;
} {
  const restrict = override?.restrictToAllowedSlots ?? room.restrictToAllowedSlots ?? false;
  const allowedSet = new Set(
    override?.allowedSlotIds ?? (room.allowedSlots ?? []).map((entry) => entry.slotId),
  );
  const visibleSlots: RoomSlotStatus[] = [];
  let activeTotal = 0;
  let openCount = 0;
  let blockedCount = 0;

  for (const slot of slots) {
    const allowed = !restrict || allowedSet.has(slot.id);
    if (!slot.active && !allowedSet.has(slot.id)) continue;
    const blockers = slotBlockingPeriods(slot, room.unavailabilities);
    const blocked = blockers.length > 0;
    const effectiveOpen = slot.active && allowed && !blocked;
    if (slot.active) {
      activeTotal++;
      if (effectiveOpen) openCount++;
      else if (allowed && blocked) blockedCount++;
    }
    visibleSlots.push({
      slot,
      blockers,
      reasons: slotBlockingReasons(blockers),
      blocked,
      allowed,
      effectiveOpen,
    });
  }

  return { visibleSlots, activeTotal, openCount, blockedCount };
}

export function roomBlockSignature(
  block: Pick<RoomBlockSummaryInput, "dayOfWeek" | "startMin" | "endMin" | "reason">,
): string {
  return `${block.dayOfWeek}:${block.startMin}:${block.endMin}:${normalizeBlockReason(block.reason)}`;
}

export function buildSharedBlockCounts(
  rooms: readonly Pick<RoomSummaryInput, "id" | "unavailabilities">[],
): Map<string, number> {
  const roomsBySig = new Map<string, Set<string>>();
  for (const room of rooms) {
    for (const block of room.unavailabilities) {
      const sig = roomBlockSignature(block);
      const set = roomsBySig.get(sig) ?? new Set<string>();
      set.add(room.id);
      roomsBySig.set(sig, set);
    }
  }
  const counts = new Map<string, number>();
  for (const [sig, set] of roomsBySig) {
    counts.set(sig, set.size);
  }
  return counts;
}

/** Collapse sorted ISO weekdays into compact locale-formatted spans (3+ consecutive days use a dash). */
export function formatCompactWeekdaySpans(
  days: readonly number[],
  formatDay: (dayOfWeek: number) => string,
): string {
  const unique = [...new Set(days)]
    .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7)
    .sort((a, b) => a - b);
  if (unique.length === 0) return "";
  const parts: string[] = [];
  let start = unique[0]!;
  let prev = start;
  const flush = () => {
    if (prev - start >= 2) {
      parts.push(`${formatDay(start)}–${formatDay(prev)}`);
    } else if (prev > start) {
      parts.push(formatDay(start), formatDay(prev));
    } else {
      parts.push(formatDay(start));
    }
  };
  for (let i = 1; i < unique.length; i++) {
    const current = unique[i]!;
    if (current === prev + 1) {
      prev = current;
    } else {
      flush();
      start = current;
      prev = current;
    }
  }
  flush();
  return parts.join(", ");
}

/** Merge identical times across weekdays (e.g. Mon–Thu 19:00–21:00) and same-day multiple slots (e.g. Wed 07:30–15:20, 16:05–17:00). */
export function formatMergedTimeSpans(
  periods: readonly Pick<RoomBlockSummaryInput, "dayOfWeek" | "startMin" | "endMin">[],
  formatDay: (dayOfWeek: number) => string,
): string {
  const deduped = new Map<string, { dayOfWeek: number; startMin: number; endMin: number }>();
  for (const p of periods) {
    deduped.set(`${p.dayOfWeek}:${p.startMin}:${p.endMin}`, {
      dayOfWeek: p.dayOfWeek,
      startMin: p.startMin,
      endMin: p.endMin,
    });
  }
  const byRange = new Map<string, { startMin: number; endMin: number; days: number[] }>();
  for (const p of deduped.values()) {
    const rangeKey = `${p.startMin}:${p.endMin}`;
    const entry = byRange.get(rangeKey) ?? { startMin: p.startMin, endMin: p.endMin, days: [] };
    entry.days.push(p.dayOfWeek);
    byRange.set(rangeKey, entry);
  }

  const singleDayBuckets = new Map<number, { startMin: number; endMin: number }[]>();
  const rendered: { sortDay: number; sortMin: number; sortEndMin: number; text: string }[] = [];

  for (const entry of byRange.values()) {
    const sortedDays = [...entry.days].sort((a, b) => a - b);
    if (sortedDays.length > 1) {
      rendered.push({
        sortDay: sortedDays[0]!,
        sortMin: entry.startMin,
        sortEndMin: entry.endMin,
        text: `${formatCompactWeekdaySpans(sortedDays, formatDay)} ${minToHm(entry.startMin)}–${minToHm(entry.endMin)}`,
      });
    } else {
      const day = sortedDays[0]!;
      const list = singleDayBuckets.get(day) ?? [];
      list.push({ startMin: entry.startMin, endMin: entry.endMin });
      singleDayBuckets.set(day, list);
    }
  }

  for (const [day, list] of singleDayBuckets) {
    list.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
    const ranges = list.map((r) => `${minToHm(r.startMin)}–${minToHm(r.endMin)}`).join(", ");
    rendered.push({
      sortDay: day,
      sortMin: list[0]!.startMin,
      sortEndMin: list[0]!.endMin,
      text: `${formatDay(day)} ${ranges}`,
    });
  }

  rendered.sort(
    (a, b) =>
      a.sortDay - b.sortDay ||
      a.sortMin - b.sortMin ||
      a.sortEndMin - b.sortEndMin ||
      (a.text < b.text ? -1 : a.text > b.text ? 1 : 0),
  );
  return rendered.map((item) => item.text).join(" · ");
}

export function groupRoomBlocksByReason<T extends RoomBlockSummaryInput>(
  blocks: readonly T[],
  sharedCounts?: ReadonlyMap<string, number>,
): RoomReasonBlockGroup<T>[] {
  const byKey = new Map<string, { reason: string | null; blocks: T[] }>();
  for (const block of blocks) {
    const clean = normalizeBlockReason(block.reason);
    const key = clean ? `reason:${clean}` : "__none__";
    const group = byKey.get(key) ?? { reason: clean || null, blocks: [] };
    group.blocks.push(block);
    byKey.set(key, group);
  }
  const groups: RoomReasonBlockGroup<T>[] = [];
  for (const [key, group] of byKey) {
    group.blocks.sort(
      (a, b) =>
        a.dayOfWeek - b.dayOfWeek ||
        a.startMin - b.startMin ||
        a.endMin - b.endMin ||
        a.id.localeCompare(b.id),
    );
    let sharedRoomCount = 0;
    if (sharedCounts && group.blocks.length > 0) {
      const counts = group.blocks.map((b) => sharedCounts.get(roomBlockSignature(b)) ?? 1);
      const minCount = Math.min(...counts);
      if (minCount >= 2) sharedRoomCount = minCount;
    }
    groups.push({ key, reason: group.reason, blocks: group.blocks, sharedRoomCount });
  }
  // Show room-specific exceptions first, then narrower shared groups before school-wide schedules.
  groups.sort((a, b) => {
    const aShared = a.sharedRoomCount >= 2 ? 1 : 0;
    const bShared = b.sharedRoomCount >= 2 ? 1 : 0;
    if (aShared !== bShared) return aShared - bShared;
    if (a.sharedRoomCount !== b.sharedRoomCount) return a.sharedRoomCount - b.sharedRoomCount;
    const firstA = a.blocks[0]!;
    const firstB = b.blocks[0]!;
    return (
      firstA.dayOfWeek - firstB.dayOfWeek ||
      firstA.startMin - firstB.startMin ||
      a.key.localeCompare(b.key)
    );
  });
  return groups;
}

export function groupRoomBlocksByDay<T extends RoomBlockSummaryInput>(
  blocks: readonly T[],
): RoomDayBlockGroup<T>[] {
  const byDay = new Map<number, T[]>();
  for (const block of blocks) {
    const list = byDay.get(block.dayOfWeek) ?? [];
    list.push(block);
    byDay.set(block.dayOfWeek, list);
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => a - b)
    .map(([dayOfWeek, list]) => ({
      dayOfWeek,
      blocks: list.sort(
        (a, b) => a.startMin - b.startMin || a.endMin - b.endMin || a.id.localeCompare(b.id),
      ),
    }));
}

/** Detect recurring blocked periods shared identically across 2+ rooms, grouped by (reason, room set). */
export function summarizeSharedRoomRules(
  rooms: readonly Pick<RoomSummaryInput, "id" | "name" | "unavailabilities">[],
): SharedRoomRule[] {
  if (rooms.length < 2) return [];
  const roomIndex = new Map(rooms.map((r, index) => [r.id, { name: r.name, index }]));
  const bySig = new Map<
    string,
    {
      dayOfWeek: number;
      startMin: number;
      endMin: number;
      reason: string | null;
      entries: { roomId: string; blockIds: string[] }[];
    }
  >();

  for (const room of rooms) {
    const byRoomSig = new Map<string, Set<string>>();
    for (const block of room.unavailabilities) {
      const sig = roomBlockSignature(block);
      let ids = byRoomSig.get(sig);
      if (!ids) {
        ids = new Set<string>();
        byRoomSig.set(sig, ids);
      }
      ids.add(block.id);
      if (!bySig.has(sig)) {
        bySig.set(sig, {
          dayOfWeek: block.dayOfWeek,
          startMin: block.startMin,
          endMin: block.endMin,
          reason: normalizeBlockReason(block.reason) || null,
          entries: [],
        });
      }
    }
    for (const [sig, ids] of byRoomSig) {
      bySig.get(sig)!.entries.push({
        roomId: room.id,
        blockIds: [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      });
    }
  }

  type SpanAccumulator = {
    startMin: number;
    endMin: number;
    days: Set<number>;
    blockIds: string[];
  };
  const byRule = new Map<
    string,
    {
      reason: string | null;
      roomIds: string[];
      periods: { dayOfWeek: number; startMin: number; endMin: number }[];
      spanMap: Map<string, SpanAccumulator>;
      blockIds: string[];
    }
  >();

  const sortedBuckets = [...bySig.values()].sort(
    (a, b) =>
      a.dayOfWeek - b.dayOfWeek ||
      a.startMin - b.startMin ||
      a.endMin - b.endMin ||
      ((a.reason ?? "") < (b.reason ?? "")
        ? -1
        : (a.reason ?? "") > (b.reason ?? "")
          ? 1
          : 0),
  );

  for (const bucket of sortedBuckets) {
    if (bucket.entries.length < 2) continue;
    const sortedEntries = [...bucket.entries].sort(
      (a, b) => (roomIndex.get(a.roomId)?.index ?? 0) - (roomIndex.get(b.roomId)?.index ?? 0),
    );
    const roomIds = sortedEntries.map((e) => e.roomId);
    const ruleKey = JSON.stringify([bucket.reason, roomIds]);
    const rule = byRule.get(ruleKey) ?? {
      reason: bucket.reason,
      roomIds,
      periods: [],
      spanMap: new Map<string, SpanAccumulator>(),
      blockIds: [],
    };
    rule.periods.push({
      dayOfWeek: bucket.dayOfWeek,
      startMin: bucket.startMin,
      endMin: bucket.endMin,
    });
    const spanKey = `${bucket.startMin}:${bucket.endMin}`;
    const span = rule.spanMap.get(spanKey) ?? {
      startMin: bucket.startMin,
      endMin: bucket.endMin,
      days: new Set<number>(),
      blockIds: [],
    };
    span.days.add(bucket.dayOfWeek);
    for (const entry of sortedEntries) {
      for (const blockId of entry.blockIds) {
        rule.blockIds.push(blockId);
        span.blockIds.push(blockId);
      }
    }
    rule.spanMap.set(spanKey, span);
    byRule.set(ruleKey, rule);
  }

  const rules: SharedRoomRule[] = [];
  for (const [key, rule] of byRule) {
    rule.periods.sort(
      (a, b) => a.dayOfWeek - b.dayOfWeek || a.startMin - b.startMin || a.endMin - b.endMin,
    );
    const spans: SharedRoomRuleSpan[] = [...rule.spanMap.entries()]
      .map(([spanKey, span]) => ({
        key: `${key}::${spanKey}`,
        startMin: span.startMin,
        endMin: span.endMin,
        daysOfWeek: [...span.days].sort((a, b) => a - b),
        blockIds: span.blockIds,
      }))
      .sort(
        (a, b) =>
          (a.daysOfWeek[0] ?? 0) - (b.daysOfWeek[0] ?? 0) ||
          a.startMin - b.startMin ||
          a.endMin - b.endMin,
      );
    rules.push({
      key,
      reason: rule.reason,
      roomIds: rule.roomIds,
      roomNames: rule.roomIds.map((id) => roomIndex.get(id)?.name ?? id),
      allRooms: rule.roomIds.length === rooms.length,
      periods: rule.periods,
      spans,
      blockIds: rule.blockIds,
    });
  }

  rules.sort(
    (a, b) =>
      b.roomIds.length - a.roomIds.length ||
      b.periods.length - a.periods.length ||
      (a.reason ?? "").localeCompare(b.reason ?? "") ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  return rules;
}
