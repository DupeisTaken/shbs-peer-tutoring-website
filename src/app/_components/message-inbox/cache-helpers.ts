import type { QueryClient } from "@tanstack/react-query";
import { api } from "~/trpc/react";
import { trpcProcedureKey } from "~/lib/trpc-query-key";

export type ObservedHiddenValue = Date | string;

type CachedInboxRow = {
  id: string;
  body?: string | null;
  hiddenAt?: Date | string | null;
  readAt?: Date | string | null;
};

type CachedInboxPage = {
  rows: CachedInboxRow[];
  more?: boolean;
};

export function isInboxQueryKey(queryKey: readonly unknown[]): boolean {
  const first = queryKey[0];
  if (!Array.isArray(first) || first.length < 2) return false;
  return (
    first[0] === "messaging" &&
    (first[1] === "inboxPage" || first[1] === "inbox")
  );
}

export function sameHiddenAt(
  left: ObservedHiddenValue | undefined,
  right: ObservedHiddenValue,
): boolean {
  if (left === right) return true;
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() === right.getTime();
  }
  return false;
}

function isCachedInboxRow(value: unknown): value is CachedInboxRow {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string"
  );
}

function isCachedInboxPage(value: unknown): value is CachedInboxPage {
  return (
    typeof value === "object" &&
    value !== null &&
    "rows" in value &&
    Array.isArray(value.rows)
  );
}

export function extractInboxRows(
  data: unknown,
): readonly CachedInboxRow[] | null {
  if (Array.isArray(data)) {
    const rows: CachedInboxRow[] = [];
    for (const item of data) {
      if (isCachedInboxRow(item)) rows.push(item);
    }
    return rows;
  }
  if (isCachedInboxPage(data)) {
    const rows: CachedInboxRow[] = [];
    for (const item of data.rows) {
      if (isCachedInboxRow(item)) rows.push(item);
    }
    return rows;
  }
  return null;
}

function rowsHaveHiddenId(
  rows: unknown[],
  ids: ReadonlySet<string>,
): boolean {
  for (const row of rows) {
    if (!isCachedInboxRow(row)) continue;
    if (ids.has(row.id) && (row.hiddenAt != null || row.body === null)) {
      return true;
    }
  }
  return false;
}

export function inboxDataHasHiddenId(
  data: unknown,
  ids: ReadonlySet<string>,
): boolean {
  if (ids.size === 0 || data == null) return false;
  if (Array.isArray(data)) return rowsHaveHiddenId(data, ids);
  if (isCachedInboxPage(data)) return rowsHaveHiddenId(data.rows, ids);
  return false;
}

function rowsNeedRedaction(
  rows: unknown[],
  hiddenMap: ReadonlyMap<string, ObservedHiddenValue>,
): boolean {
  for (const row of rows) {
    if (!isCachedInboxRow(row)) continue;
    if (
      hiddenMap.has(row.id) &&
      (row.body !== null || row.hiddenAt == null)
    ) {
      return true;
    }
  }
  return false;
}

function inboxDataNeedsRedaction(
  data: unknown,
  hiddenMap: ReadonlyMap<string, ObservedHiddenValue>,
): boolean {
  if (hiddenMap.size === 0 || data == null) return false;
  if (Array.isArray(data)) return rowsNeedRedaction(data, hiddenMap);
  if (isCachedInboxPage(data)) return rowsNeedRedaction(data.rows, hiddenMap);
  return false;
}

function redactInboxRows<T>(
  rows: readonly T[],
  hiddenMap: ReadonlyMap<string, ObservedHiddenValue>,
): readonly T[] {
  let changed = false;
  const next = rows.map((row) => {
    if (!isCachedInboxRow(row)) return row;
    const observedHiddenAt = hiddenMap.get(row.id);
    if (observedHiddenAt === undefined) return row;
    if (row.body === null && row.hiddenAt != null) return row;
    changed = true;
    return {
      ...row,
      body: null,
      hiddenAt: row.hiddenAt ?? observedHiddenAt,
    };
  });
  return changed ? next : rows;
}

export function redactHiddenMessagesInCache(
  queryClient: QueryClient,
  hiddenMap: ReadonlyMap<string, ObservedHiddenValue>,
) {
  if (hiddenMap.size === 0) return;
  const procedureKeys = [
    trpcProcedureKey(api.messaging.inboxPage, ["messaging", "inboxPage"]),
    trpcProcedureKey(api.messaging.inbox, ["messaging", "inbox"]),
  ];
  for (const queryKey of procedureKeys) {
    const matchingQueries = queryClient.getQueryCache().findAll({
      queryKey,
      predicate: (query) => inboxDataNeedsRedaction(query.state.data, hiddenMap),
    });
    if (matchingQueries.length === 0) continue;
    const preserved = matchingQueries.map((query) => ({
      queryKey: query.queryKey,
      updatedAt: query.state.dataUpdatedAt,
      wasInvalidated: query.state.isInvalidated,
    }));
    for (const entry of preserved) {
      queryClient.setQueriesData(
        { queryKey: entry.queryKey, exact: true },
        (current: unknown) => {
          if (Array.isArray(current)) {
            return redactInboxRows(current as readonly unknown[], hiddenMap);
          }
          if (isCachedInboxPage(current)) {
            const nextRows = redactInboxRows(current.rows, hiddenMap);
            return nextRows === current.rows
              ? current
              : { ...current, rows: nextRows };
          }
          return current;
        },
        entry.updatedAt > 0 ? { updatedAt: entry.updatedAt } : undefined,
      );
      if (entry.wasInvalidated) {
        void queryClient.invalidateQueries({
          queryKey: entry.queryKey,
          exact: true,
          refetchType: "none",
        });
      }
    }
  }
}

function rowsNeedReadReconcile(rows: unknown[], messageId: string): boolean {
  for (const row of rows) {
    if (!isCachedInboxRow(row)) continue;
    if (row.id === messageId && row.readAt == null) return true;
  }
  return false;
}

function inboxDataNeedsReadReconcile(
  data: unknown,
  messageId: string,
): boolean {
  if (data == null) return false;
  if (Array.isArray(data)) return rowsNeedReadReconcile(data, messageId);
  if (isCachedInboxPage(data))
    return rowsNeedReadReconcile(data.rows, messageId);
  return false;
}

function reconcileReadRows<T>(
  rows: readonly T[],
  messageId: string,
  readAt: Date,
): readonly T[] {
  let changed = false;
  const next = rows.map((row) => {
    if (!isCachedInboxRow(row)) return row;
    if (row.id !== messageId || row.readAt != null) return row;
    changed = true;
    return { ...row, readAt };
  });
  return changed ? next : rows;
}

export function reconcileReadInInboxCache(
  queryClient: QueryClient,
  messageId: string,
  readAt: Date,
) {
  const procedureKeys = [
    trpcProcedureKey(api.messaging.inboxPage, ["messaging", "inboxPage"]),
    trpcProcedureKey(api.messaging.inbox, ["messaging", "inbox"]),
  ];
  for (const queryKey of procedureKeys) {
    queryClient.setQueriesData(
      {
        queryKey,
        predicate: (query) =>
          inboxDataNeedsReadReconcile(query.state.data, messageId),
      },
      (current: unknown) => {
        if (Array.isArray(current)) {
          return reconcileReadRows(
            current as readonly unknown[],
            messageId,
            readAt,
          );
        }
        if (isCachedInboxPage(current)) {
          const nextRows = reconcileReadRows(current.rows, messageId, readAt);
          return nextRows === current.rows
            ? current
            : { ...current, rows: nextRows };
        }
        return current;
      },
    );
  }
}

export function removeMessagingQueries(queryClient: QueryClient) {
  queryClient.removeQueries({
    queryKey: trpcProcedureKey(api.messaging.recipients, [
      "messaging",
      "recipients",
    ]),
  });
  queryClient.removeQueries({
    queryKey: trpcProcedureKey(api.messaging.inboxPage, [
      "messaging",
      "inboxPage",
    ]),
  });
  queryClient.removeQueries({
    queryKey: trpcProcedureKey(api.messaging.inbox, ["messaging", "inbox"]),
  });
  queryClient.removeQueries({
    queryKey: trpcProcedureKey(api.messaging.permission, [
      "messaging",
      "permission",
    ]),
  });
}
