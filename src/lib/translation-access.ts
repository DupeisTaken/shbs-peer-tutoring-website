const TRANSLATABLE_ROLES = [
  "HEAD",
  "ADMIN",
  "COORDINATOR",
  "TUTOR",
  "CREW",
  "STUDENT",
];

/** Editing is an explicit assignment; management review never grants that assignment. */
export function translationAccess(
  account:
    | {
        role?: string | null;
        canTranslate?: boolean | null;
        suspendedAt?: Date | null;
        mergedIntoId?: string | null;
        recoveryVoidedAt?: Date | null;
      }
    | null
    | undefined,
) {
  if (
    !account ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt
  ) {
    return { edit: false, publish: false, request: false, enter: false };
  }
  const role = account.role;
  const edit =
    typeof role === "string" &&
    TRANSLATABLE_ROLES.includes(role) &&
    account.canTranslate === true;
  const publish = role === "ADMIN" || role === "HEAD";
  const request = role === "COORDINATOR";
  return { edit, publish, request, enter: edit || publish || request };
}
