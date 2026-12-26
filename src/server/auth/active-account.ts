export interface AccountActivityState {
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
}

/** Pure active-account predicate: neither suspended, merged, nor voided by recovery. */
export function isActiveAccountState<T extends AccountActivityState>(
  user: T | null | undefined,
): user is T {
  return Boolean(
    user && !user.suspendedAt && !user.mergedIntoId && !user.recoveryVoidedAt,
  );
}
