import { hashKey, type QueryKey } from "@tanstack/react-query";
import { settleRefreshes } from "./settle-refreshes";
import { invalidateWorkloads } from "./workload-cache";
import {
  invalidateAndReport,
  type InvalidationTarget,
} from "./invalidate-refresh";

/** A changed enrollment affects roster rows, ownership labels, attendance summaries and
 * pairing membership together. Keep these invalidations shared across decision screens. */
type RefreshOptions = {
  reportErrors?: boolean;
  /** Skip invalidating `utils.admin.tutees` entirely. */
  skipTutees?: boolean;
  /** Exclude one exact `admin.tutees` query key that the caller fetches directly via `refreshAndRead`
   * while still invalidating and awaiting any other cached variants under the `admin.tutees` prefix. */
  excludeTuteesKey?: QueryKey;
};
type Invalidator = InvalidationTarget;
export function invalidateTuteeViews(
  utils: {
    admin: {
      tutees: Invalidator;
      tuteeStats: Invalidator;
      pairings: Invalidator;
      accounts: Invalidator;
      assignmentWorkloads?: Invalidator;
    };
    tutor?: { workloadPreference?: Invalidator };
    tuteeHistory: Invalidator;
  },
  options?: RefreshOptions,
) {
  const excludedTuteesHash = options?.excludeTuteesKey
    ? hashKey(options.excludeTuteesKey)
    : null;
  // Optional reporting preserves React Query's wait for every matching read.
  return settleRefreshes([
    ...(options?.skipTutees
      ? []
      : [
          () =>
            options?.reportErrors
              ? invalidateAndReport(
                  utils.admin.tutees,
                  options.excludeTuteesKey
                    ? { excludeKey: options.excludeTuteesKey }
                    : undefined,
                )
              : excludedTuteesHash !== null
                ? utils.admin.tutees.invalidate(undefined, {
                    predicate(query) {
                      return (
                        query.queryKey === undefined ||
                        hashKey(query.queryKey) !== excludedTuteesHash
                      );
                    },
                  })
                : utils.admin.tutees.invalidate(),
        ]),
    ...[
      utils.admin.tuteeStats,
      utils.admin.pairings,
      utils.admin.accounts,
      utils.tuteeHistory,
    ].map(
      (view) => () =>
        options?.reportErrors ? invalidateAndReport(view) : view.invalidate(),
    ),
    ...(utils.admin.assignmentWorkloads || utils.tutor?.workloadPreference
      ? [() => invalidateWorkloads(utils, options?.reportErrors)]
      : []),
  ]);
}
