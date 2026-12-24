"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";

type Restriction = RouterOutputs["studentWorkflow"]["signupRestriction"];
export type SourceRefreshOwner = { queued: boolean; work: Promise<void> | null };

/** Per-provider coordinator for coalesced snapshot refreshes. Releases idle
 * entries once work settles and guards against obsolete completions removing
 * a newer owner registered for the same snapshot key. */
export function createSnapshotRefreshOwners() {
  const owners = new Map<string, SourceRefreshOwner>();
  return {
    get size() {
      return owners.size;
    },
    hasActive(snapshotKey: string) {
      return !!owners.get(snapshotKey)?.work;
    },
    run(
      snapshotKey: string,
      execute: (owner: SourceRefreshOwner) => Promise<void>,
      onSettled?: (hasActiveOwner: boolean) => void,
    ): Promise<void> {
      const existing = owners.get(snapshotKey);
      if (existing?.work) {
        existing.queued = true;
        return existing.work;
      }
      let resolvePending!: () => void;
      let rejectPending!: (reason?: unknown) => void;
      const pending = new Promise<void>((resolve, reject) => {
        resolvePending = resolve;
        rejectPending = reject;
      });
      // Register `owner.work` before invoking `execute` so synchronous re-entrant
      // calls coalesce cleanly and synchronous throws leave zero stale work.
      const owner: SourceRefreshOwner = { queued: true, work: pending };
      owners.set(snapshotKey, owner);
      const finish = () => {
        owner.queued = false;
        if (owner.work === pending) owner.work = null;
        if (owners.get(snapshotKey) === owner) {
          owners.delete(snapshotKey);
        }
        onSettled?.(!!owners.get(snapshotKey)?.work);
      };
      try {
        Promise.resolve(execute(owner)).then(
          () => {
            finish();
            resolvePending();
          },
          (error: unknown) => {
            finish();
            rejectPending(error);
          },
        );
      } catch (error) {
        finish();
        rejectPending(error);
      }
      return pending;
    },
    retire(snapshotKey: string) {
      const owner = owners.get(snapshotKey);
      if (!owner) return;
      owner.queued = false;
      owners.delete(snapshotKey);
    },
    clear() {
      for (const owner of owners.values()) owner.queued = false;
      owners.clear();
    },
  };
}

const RestrictionContext = createContext<{
  blocked: boolean;
  ready: boolean;
  error: boolean;
  retrying: boolean;
  refreshAfterSourceRead: () => Promise<void>;
} | null>(null);

export const useStudentSignupRestriction = () => useContext(RestrictionContext);

/** One query serves the header and Requests. Initial SSR evidence is retained;
 * normal identity invalidation rechecks it without another polling lifecycle. */
export function StudentSignupRestrictionProvider({
  initialRestriction,
  snapshotKey,
  children,
}: {
  initialRestriction: Restriction;
  snapshotKey: string;
  children: ReactNode;
}) {
  const router = useRouter();
  const client = useQueryClient();
  const input = useMemo(
    () => ({ displayedTermId: initialRestriction.intakeTermId, snapshotKey }),
    [initialRestriction.intakeTermId, snapshotKey],
  );
  const key = useMemo(
    () => getQueryKey(api.studentWorkflow.signupRestriction, input, "query"),
    [input],
  );
  const query = api.studentWorkflow.signupRestriction.useQuery(input, {
    initialData: initialRestriction,
  });
  const { refetch } = query;
  const [checkingScope, setCheckingScope] = useState<string | null>(null);
  if (checkingScope !== null && checkingScope !== snapshotKey) {
    setCheckingScope(null);
  }
  const checkingSources = checkingScope === snapshotKey;
  const [sourceRefreshes] = useState(createSnapshotRefreshOwners);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      sourceRefreshes.clear();
    };
  }, [sourceRefreshes]);
  useEffect(() => {
    return () => {
      sourceRefreshes.retire(snapshotKey);
    };
  }, [snapshotKey, sourceRefreshes]);
  const refreshAfterSourceRead = useCallback(() => {
    if (!mounted.current) return Promise.resolve();
    if (!sourceRefreshes.hasActive(snapshotKey)) {
      setCheckingScope(snapshotKey);
    }
    return sourceRefreshes.run(
      snapshotKey,
      async (sourceRefresh) => {
        // An older pending read cannot certify rows that were just refreshed.
        // Join it, then issue one read after those source results; coalesce siblings.
        if (client.getQueryState(key)?.fetchStatus === "fetching")
          await refetch({ cancelRefetch: false });
        while (sourceRefresh.queued && mounted.current) {
          sourceRefresh.queued = false;
          const result = await refetch({ cancelRefetch: false });
          if (result.error) break;
        }
      },
      (hasActiveOwner) => {
        if (mounted.current && !hasActiveOwner) {
          setCheckingScope((scope) => (scope === snapshotKey ? null : scope));
        }
      },
    );
  }, [client, key, refetch, snapshotKey, sourceRefreshes]);
  const samePeriod =
    query.data.intakeTermId === initialRestriction.intakeTermId;
  const refreshedPeriod = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (query.error || query.isFetching || samePeriod) return;
    if (refreshedPeriod.current === query.data.intakeTermId) return;
    refreshedPeriod.current = query.data.intakeTermId;
    // Refresh only after an authoritative period change. Hold creation while
    // the server replaces labels, permissions and the period namespace.
    router.refresh();
  }, [
    query.data.intakeTermId,
    query.error,
    query.isFetching,
    router,
    samePeriod,
  ]);
  return (
    <RestrictionContext.Provider
      value={{
        blocked: samePeriod && query.data.blocked,
        ready:
          samePeriod && !query.error && !query.isFetching && !checkingSources,
        error: !!query.error,
        retrying: query.isFetching || checkingSources,
        refreshAfterSourceRead,
      }}
    >
      {children}
    </RestrictionContext.Provider>
  );
}

export function StudentSignupAction({
  initiallyBlocked,
  departed,
}: {
  initiallyBlocked: boolean;
  departed: boolean;
}) {
  const restriction = useStudentSignupRestriction();
  const t = useTranslations("tuteePortal");
  if (
    departed ||
    (restriction ? restriction.blocked || !restriction.ready : initiallyBlocked)
  )
    return null;
  return (
    <Link href="/tutee" className="btn-primary" prefetch={false}>
      {t("requestTutor")}
    </Link>
  );
}

export function StudentSignupRestrictionFeedback() {
  const restriction = useStudentSignupRestriction();
  const t = useTranslations("participantRecovery");
  if (!restriction) return null;
  return (
    <QueryFeedback
      hasData
      loading={false}
      error={restriction.error}
      retrying={restriction.retrying}
      loadingTitle={t("loading")}
      errorTitle={t("refreshFailed")}
      retryLabel={t("retry")}
      onRetry={() => void restriction.refreshAfterSourceRead()}
    />
  );
}
