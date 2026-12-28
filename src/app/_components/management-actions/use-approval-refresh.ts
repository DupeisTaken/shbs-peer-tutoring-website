import { useLayoutEffect, useRef, useState } from "react";
import { settleRefreshes } from "~/lib/settle-refreshes";
import {
  collectApprovalRefreshReads,
  type ApprovalTrpcUtils,
  type RefetchApprovalQueue,
} from "./refresh-targets";

export function useApprovalRefresh({
  utils,
  refetchQueue,
}: {
  utils: ApprovalTrpcUtils;
  refetchQueue: RefetchApprovalQueue;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [activeWriteIds, setActiveWriteIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const activeWriteIdsRef = useRef<Set<string>>(new Set());
  const refreshInFlight = useRef(false);
  const refreshPromiseRef = useRef<Promise<void> | null>(null);
  const dirtyOperationsRef = useRef<Set<string>>(new Set());
  const dirtyNeedsPassRef = useRef(false);
  const failedOperationsRef = useRef<Set<string>>(new Set());
  const refetchQueueRef = useRef(refetchQueue);
  useLayoutEffect(() => {
    refetchQueueRef.current = refetchQueue;
  }, [refetchQueue]);

  const tryBeginWrite = (id: string) => {
    if (
      activeWriteIdsRef.current.has(id) ||
      refreshInFlight.current ||
      refreshFailed
    ) {
      return false;
    }
    activeWriteIdsRef.current.add(id);
    setActiveWriteIds(new Set(activeWriteIdsRef.current));
    return true;
  };

  const endWrite = (id: string) => {
    if (!activeWriteIdsRef.current.delete(id)) return;
    setActiveWriteIds(new Set(activeWriteIdsRef.current));
  };

  const refresh = (operation?: string): Promise<void> => {
    if (operation) {
      dirtyOperationsRef.current.add(operation);
    }
    dirtyNeedsPassRef.current = true;
    if (refreshInFlight.current) {
      return refreshPromiseRef.current ?? Promise.resolve();
    }
    refreshInFlight.current = true;
    setRefreshing(true);
    const run = (async () => {
      try {
        while (dirtyNeedsPassRef.current) {
          dirtyNeedsPassRef.current = false;
          const batchOperations = new Set<string>([
            ...failedOperationsRef.current,
            ...dirtyOperationsRef.current,
          ]);
          dirtyOperationsRef.current.clear();
          const reads = collectApprovalRefreshReads({
            utils,
            refetchQueue: () => refetchQueueRef.current(),
            operations: batchOperations,
          });
          try {
            await settleRefreshes(reads);
            failedOperationsRef.current.clear();
            setRefreshFailed(false);
          } catch {
            for (const op of batchOperations) {
              failedOperationsRef.current.add(op);
            }
            for (const op of dirtyOperationsRef.current) {
              failedOperationsRef.current.add(op);
            }
            dirtyOperationsRef.current.clear();
            dirtyNeedsPassRef.current = false;
            setRefreshFailed(true);
            break;
          }
        }
      } finally {
        refreshInFlight.current = false;
        refreshPromiseRef.current = null;
        setRefreshing(false);
      }
    })();
    refreshPromiseRef.current = run;
    return run;
  };

  return {
    refreshing,
    refreshFailed,
    activeWriteIds,
    tryBeginWrite,
    endWrite,
    refresh,
  };
}
