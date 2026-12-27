"use client";

import {
  Fragment,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import {
  useSessionViewState,
  useSessionPageScroll,
  useSessionAccessDenied,
  useSessionViewVerified,
} from "~/app/_components/session-view-state";
import {
  useNotificationRecordReveal,
  type NotificationRecordArrival,
} from "~/app/_components/use-notification-record-reveal";
import {
  tutorDirectoryAnchor,
  tutorIdFromDirectoryHash,
} from "~/lib/tutor-directory-link";
import { useRosterSort } from "~/app/_components/roster-view-state";
import {
  userDirectoryView,
  userDirectoryViewParser,
  userDirectoryFilters,
  type UserDirectoryView,
} from "~/lib/management-view-state";
import { participantNameLabel } from "~/app/_components/participant-name";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { AccountDeletion } from "~/app/_components/account-deletion";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { useActionReview } from "~/app/_components/ui/action-review";
import { QueuedApprovalNotice } from "~/app/_components/queued-approval-notice";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { useReadOnly } from "~/app/_components/read-only";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { DisclosureSection } from "~/app/_components/ui/disclosure-section";
import { CombineRecords } from "~/app/_components/combine-records";
import {
  emptyUserFilters,
  indexUserFilterRow,
  matchesIndexedUserFilters,
  normalizeUserFilters,
  type UserFilters,
} from "~/lib/user-filters";
import { normalizeSearchText } from "~/lib/person-search";
import { api } from "~/trpc/react";
import { compare, type Sort } from "~/app/_components/sortable";
import { useDialog } from "~/app/_components/confirm-dialog";
import { UserDetailsHost } from "./user-details";
import { UserFiltersBar } from "./user-filters-bar";
import { AccountAppealsSection } from "./account-appeals-section";
import { useUserSuspension } from "./use-user-suspension";
import { SuspensionNotices } from "./suspension-notices";
import { UsersTable, type UserDirectoryRow } from "./users-table";
import { DirectoryEditors } from "./directory-editors";

export default function UsersPage() {
  const t = useTranslations();
  const locale = useLocale();
  const localizeError = useCallback(
    (err: ClientErrorLike) =>
      localizeAccountErrorOrFallback(
        err?.message,
        locale,
        formatClientError(err, t),
      ),
    [locale, t],
  );
  const nameFor = useCallback(
    (name: string | null | undefined, username?: string | null) =>
      participantNameLabel(name, username, t("participantNames.unnamed")),
    [t],
  );
  const readOnly = useReadOnly();
  const utils = api.useUtils();
  const accounts = api.admin.accounts.useQuery();
  const directoryDenied = useSessionAccessDenied(accounts);
  const verified = useSessionViewVerified();
  const [linkedTutorId, setLinkedTutorId] = useState<string | null>(null);
  const [directoryDetailsOpen, setDirectoryDetailsOpen] = useState(false);
  const directorySearch = useRef<HTMLInputElement>(null);
  const directoryRetry = useRef<HTMLButtonElement>(null);
  const [arrival, setArrival] = useState<NotificationRecordArrival | null>(
    null,
  );
  const arrivalSequence = useRef(0);
  // Incoming setup links temporarily select one authorized roster identity. They
  // never overwrite the caller's saved search/filter choices or provision a login.
  useEffect(() => {
    const reveal = () => {
      const id =
        verified && !directoryDenied
          ? tutorIdFromDirectoryHash(window.location.hash)
          : null;
      setLinkedTutorId(id);
      setArrival(
        id
          ? {
              hash: window.location.hash,
              pathname: window.location.pathname,
              sequence: ++arrivalSequence.current,
            }
          : null,
      );
    };
    reveal();
    window.addEventListener("hashchange", reveal);
    window.addEventListener("popstate", reveal);
    return () => {
      window.removeEventListener("hashchange", reveal);
      window.removeEventListener("popstate", reveal);
    };
  }, [verified, directoryDenied]);
  const leaveLinkedTutor = () => {
    setLinkedTutorId(null);
    setArrival(null);
    if (tutorIdFromDirectoryHash(window.location.hash))
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${window.location.search}`,
      );
  };
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [editingTutorId, setEditingTutorId] = useState<string | null>(null);
  const [editingTuteeId, setEditingTuteeId] = useState<string | null>(null);
  // Designed prompt dialog (replaces native window.prompt for the suspension reason).
  const { promptText, dialog } = useDialog();
  const actionReview = useActionReview();
  const { open: openActionReview, blocked: isActionBlocked } = actionReview;
  const assignUsername = api.admin.backfillStudentUsernames.useMutation();
  const assignUsernameApprovalId = !actionReview.alertActive
    ? queuedApprovalId(assignUsername.error)
    : undefined;

  const [deleteTarget, setDeleteTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [deletedIds, setDeletedIds] = useState<Set<string>>(() => new Set());
  const [combinePending, setCombinePending] = useState(false);
  const [deletionRecoveryBlocked, setDeletionRecoveryBlocked] = useState(false);

  const callerRole = accounts.data?.caller.role;
  const isHead = !readOnly && !directoryDenied && callerRole === "HEAD";
  const isAdminTier =
    !readOnly &&
    !directoryDenied &&
    ["HEAD", "ADMIN"].includes(callerRole ?? "");
  const canReadAppeals = isAdminTier;
  // Profile proposals are permitted to Coordinators; direct security and role grants remain Admin/Head.
  const canEditProfiles =
    !readOnly &&
    !directoryDenied &&
    ["HEAD", "ADMIN", "COORDINATOR"].includes(callerRole ?? "");

  const suspension = useUserSuspension({
    actionReview,
    promptText,
    isAdminTier,
  });
  const { openReinstateReview, requestSuspend } = suspension;

  const sendSetup = api.admin.sendTutorSetup.useMutation({
    onSuccess: (data, variables) =>
      setSetupInfo({
        tutorId: variables.tutorId,
        emailed: data.emailed,
      }),
  });
  const sendSetupMutateAsync = sendSetup.mutateAsync;
  const assignUsernameMutateAsync = assignUsername.mutateAsync;
  const openSendSetupReview = useCallback(
    (tutorId: string) =>
      openActionReview({
        key: `send-setup:${tutorId}`,
        title: t("admin.interventions.confirmSendSetupTitle"),
        description: t("admin.interventions.confirmSendSetup"),
        confirmLabel: t("admin.tutors.account.sendSetup"),
        confirmVariant: "primary",
        tone: "warning",
        repeatAfterRefresh: true,
        commit: () => sendSetupMutateAsync({ tutorId }),
        refresh: () => invalidateAndReport(utils.admin.accounts),
      }),
    [openActionReview, sendSetupMutateAsync, t, utils],
  );
  const [setupInfo, setSetupInfo] = useState<{
    tutorId: string;
    emailed: boolean;
  } | null>(null);

  const sort = useRosterSort(
    "users-sort-v1",
    ["name", "account", "role"],
    "name",
    !directoryDenied,
  );
  const sortToggleRef = useRef(sort.toggle);
  useLayoutEffect(() => {
    sortToggleRef.current = sort.toggle;
  }, [sort.toggle]);
  const stableSortToggle = useCallback(
    (key: string) => sortToggleRef.current(key),
    [],
  );
  const stableSort = useMemo<Sort>(
    () => ({ key: sort.key, dir: sort.dir, toggle: stableSortToggle }),
    [sort.key, sort.dir, stableSortToggle],
  );

  // Replace cross-session localStorage without migration. Editors, passwords,
  // appeal reviews and selected targets never enter the flat view allowlist.
  const [view, setView] = useSessionViewState<UserDirectoryView>({
    id: "user-directory-v1",
    initialState: userDirectoryView(),
    parse: userDirectoryViewParser,
    enabled: !directoryDenied,
    restoreReady: accounts.data !== undefined,
  });
  // Derive stable filter criteria from non-search fields only so typing in
  // search does not recreate filters and re-run directory filtering on the urgent commit.
  const filtersKey = JSON.stringify({
    roleInclude: view.roleInclude,
    roleExclude: view.roleExclude,
    statusInclude: view.statusInclude,
    statusExclude: view.statusExclude,
    accountInclude: view.accountInclude,
    accountExclude: view.accountExclude,
    showPastTutors: view.showPastTutors,
    showUnverified: view.showUnverified,
    search: "",
  });
  const filters = useMemo(
    () => userDirectoryFilters(JSON.parse(filtersKey) as UserDirectoryView),
    [filtersKey],
  );
  const search = view.search;
  const setSearch = useCallback(
    (nextSearch: string) =>
      setView((previous) => ({ ...previous, search: nextSearch })),
    [setView],
  );
  const updateFilters = useCallback(
    (next: UserFilters) =>
      setView((previous) =>
        userDirectoryView(normalizeUserFilters(next), previous.search),
      ),
    [setView],
  );
  useSessionPageScroll({
    id: "users-v1",
    scope: JSON.stringify({ ...view, sort: [sort.key, sort.dir] }),
    ready: accounts.data !== undefined && !directoryDenied,
    enabled: !directoryDenied && !linkedTutorId,
  });
  // Keep accepted deletion authoritative beside the session-owned directory
  // view: failed list refreshes cannot restore a removed combine candidate.
  const directoryRows = useMemo(
    () =>
      (accounts.data?.rows ?? []).filter(
        (row) => !row.userId || !deletedIds.has(row.userId),
      ),
    [accounts.data, deletedIds],
  );
  const indexedDirectoryRows = useMemo(
    () => directoryRows.map(indexUserFilterRow),
    [directoryRows],
  );
  const deferredSearch = useDeferredValue(search);
  const linkedTutor = linkedTutorId
    ? directoryRows
        .flatMap((row) => row.tutorDestinations)
        .find((source) => source.tutorId === linkedTutorId)
    : undefined;
  const linkedReadReady =
    accounts.data !== undefined &&
    !accounts.isFetching &&
    !accounts.error &&
    !directoryDenied;
  useNotificationRecordReveal(
    arrival,
    linkedReadReady && !!linkedTutor && !directoryDetailsOpen,
    (cancelled) =>
      setArrival((current) =>
        current?.sequence === cancelled.sequence ? null : current,
      ),
  );
  const hadDirectoryDetailsOpen = useRef(false);
  const hasLinkedTutor = !!linkedTutor;
  useEffect(() => {
    const closed = hadDirectoryDetailsOpen.current && !directoryDetailsOpen;
    hadDirectoryDetailsOpen.current = directoryDetailsOpen;
    if (
      !closed ||
      !verified ||
      directoryDenied ||
      !linkedTutorId ||
      !hasLinkedTutor
    )
      return;
    let cancelled = false;
    const pathname = window.location.pathname;
    // Editing gestures deliberately cancel incoming reveal. After native dialog
    // cleanup, recover only lost focus from its now-hidden browsing opener;
    // this does not restart that arrival or scroll away from the user's position.
    queueMicrotask(() => {
      if (
        cancelled ||
        window.location.pathname !== pathname ||
        tutorIdFromDirectoryHash(window.location.hash) !== linkedTutorId ||
        document.querySelector("dialog[open]")
      )
        return;
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        active.isConnected &&
        !active.matches(":disabled") &&
        !active.closest("[hidden], [inert]") &&
        active.getClientRects().length
      )
        return;
      const target = document.getElementById(
        tutorDirectoryAnchor(linkedTutorId),
      );
      if (
        !target?.getClientRects().length ||
        target.closest("[hidden], [inert]")
      )
        return;
      if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
      target.focus({ preventScroll: true });
    });
    return () => {
      cancelled = true;
    };
  }, [
    directoryDetailsOpen,
    directoryDenied,
    verified,
    linkedTutorId,
    hasLinkedTutor,
  ]);
  const rows = useMemo(() => {
    const needle = normalizeSearchText(deferredSearch);
    // Filtering changes only browsing; the route owns already-open details.
    const filtered: UserDirectoryRow[] = [];
    for (const entry of indexedDirectoryRows) {
      if (matchesIndexedUserFilters(entry, filters, needle)) {
        filtered.push(entry.row);
      }
    }
    if (sort.dir === "none") return filtered;
    const dir = sort.dir === "asc" ? 1 : -1;
    const compareText = (a: string, b: string) => compare(a, b, locale);
    return filtered.sort((a, b) => {
      switch (sort.key) {
        case "account":
          return compareText(a.account, b.account) * dir;
        case "role":
          return compareText(a.role ?? "", b.role ?? "") * dir;
        case "name":
        default:
          return compareText(a.name, b.name) * dir;
      }
    });
  }, [
    locale,
    indexedDirectoryRows,
    sort.key,
    sort.dir,
    filters,
    deferredSearch,
  ]);

  const handleClearDirectoryFilters = useCallback(() => {
    setSearch("");
    updateFilters(emptyUserFilters());
    directorySearch.current?.focus();
  }, [setSearch, updateFilters]);

  const handleReinstate = useCallback(
    (u: UserDirectoryRow) => {
      if (!u.userId) return;
      openReinstateReview(u.userId, u.profileVersion);
    },
    [openReinstateReview],
  );

  const handleSuspend = useCallback(
    async (u: UserDirectoryRow) => {
      if (!u.userId) return;
      await requestSuspend(u.userId, u.profileVersion);
    },
    [requestSuspend],
  );

  const handleAssignUsername = useCallback(
    (u: UserDirectoryRow) => {
      const userId = u.userId;
      if (!userId) return;
      openActionReview({
        key: `username:${userId}`,
        title: t("identityUsername.assignTitle", {
          name: participantNameLabel(
            u.name,
            u.username,
            t("participantNames.unnamed"),
          ),
        }),
        description: t("identityUsername.assignHelp"),
        confirmLabel: t("identityUsername.assign"),
        confirmVariant: "primary",
        tone: "warning",
        approvalId: queuedApprovalId,
        commit: () =>
          assignUsernameMutateAsync({
            userIds: [userId],
          }),
        refresh: () =>
          settleRefreshes([
            () => invalidateAndReport(utils.admin.accounts),
            () => invalidateAndReport(utils.account.me),
          ]),
      });
    },
    [openActionReview, assignUsernameMutateAsync, t, utils],
  );

  const handleDeleteUser = useCallback(
    (u: UserDirectoryRow) => {
      const userId = u.userId;
      if (!userId) return;
      setDeleteTarget({
        id: userId,
        name: participantNameLabel(
          u.name,
          u.username,
          t("participantNames.unnamed"),
        ),
      });
    },
    [t],
  );

  const hasActiveFilters =
    filters.role.include.length > 0 ||
    filters.role.exclude.length > 0 ||
    filters.status.include.length > 0 ||
    filters.status.exclude.length > 0 ||
    filters.account.include.length > 0 ||
    filters.account.exclude.length > 0 ||
    filters.showUnverified ||
    filters.showPastTutors;
  const hasDeferredQuery = deferredSearch.trim().length > 0;

  return (
    <UserDetailsHost
      accessDenied={directoryDenied}
      unavailable={!!accounts.error || accounts.isFetching}
      onOpenChange={setDirectoryDetailsOpen}
      onRetryAccess={() => void accounts.refetch({ cancelRefetch: false })}
      retryingAccess={accounts.isFetching}
      directoryRows={accounts.data?.rows}
      directoryReady={
        accounts.isSuccess &&
        !accounts.isFetching &&
        !accounts.error &&
        !directoryDenied
      }
      returnFocusFallback={() => {
        if (directoryDenied) return directoryRetry.current;
        // Hash navigation owns its existing source-focus recovery after Close.
        return linkedTutorId ? null : directorySearch.current;
      }}
    >
      <div className="space-y-6">
        {directoryDenied ? (
          <Fragment key="denied">
            <h1 className="page-title">{t("admin.users.title")}</h1>
            <StatePanel
              kind="denied"
              title={t("managementRecovery.denied", {
                section: t("admin.users.title"),
              })}
              action={
                <Button
                  ref={directoryRetry}
                  disabled={accounts.isFetching}
                  onClick={() => void accounts.refetch()}
                >
                  {t("uiPatterns.retry")}
                </Button>
              }
            />
          </Fragment>
        ) : (
          <Fragment key="directory">
            <DirectoryEditors
              canEditProfiles={canEditProfiles}
              isAdminTier={isAdminTier}
              isHead={isHead}
              editingProfileId={editingProfileId}
              editingTutorId={editingTutorId}
              editingTuteeId={editingTuteeId}
              accountsRows={accounts.data?.rows}
              localizeError={localizeError}
              onCloseProfile={() => setEditingProfileId(null)}
              onCloseTutor={() => setEditingTutorId(null)}
              onCloseTutee={() => setEditingTuteeId(null)}
            />
            <div>
              <h1 className="page-title">{t("admin.users.title")}</h1>
              <p className="muted mt-1">
                {isAdminTier
                  ? t("admin.users.subtitle")
                  : t("admin.users.coordinatorHint")}
              </p>
            </div>

            <section className="card space-y-3 p-4 text-sm">
              <DisclosureSection
                title={t("usersDirectory.pathways")}
                lifetime="lazy"
              >
                <div className="space-y-3 pt-3 text-slate-700">
                  <p>{t("usersDirectory.intro")}</p>
                  <p>
                    {t("usersDirectory.pathwaysTutee")}{" "}
                    <Link href="/admin/tutees" className="link">
                      {t("usersDirectory.tuteeList")}
                    </Link>
                  </p>
                  <p>
                    {t("usersDirectory.pathwaysInvite")}{" "}
                    <Link href="/admin/registration-codes" className="link">
                      {t("usersDirectory.invitations")}
                    </Link>
                  </p>
                  <p>{t("usersDirectory.pathwaysExisting")}</p>
                  <p>{t("usersDirectory.pathwaysHistory")}</p>
                </div>
              </DisclosureSection>
            </section>
            {linkedTutorId && (
              <InlineNotice
                announcement="status"
                tone={linkedReadReady && !linkedTutor ? "warning" : "info"}
                action={
                  <div className="flex flex-wrap gap-2">
                    {!linkedTutor && (
                      <Button
                        size="compact"
                        disabled={accounts.isFetching}
                        onClick={() => void accounts.refetch()}
                      >
                        {t("uiPatterns.retry")}
                      </Button>
                    )}
                    <Button size="compact" onClick={leaveLinkedTutor}>
                      {t("usersDirectory.showAll")}
                    </Button>
                  </div>
                }
              >
                {!linkedReadReady
                  ? t(
                      accounts.error
                        ? "uiPatterns.loadFailed"
                        : "common.loading",
                    )
                  : linkedTutor
                    ? t("usersDirectory.targetFound", {
                        name: nameFor(linkedTutor.name, linkedTutor.username),
                      })
                    : t("usersDirectory.targetUnavailable")}
              </InlineNotice>
            )}
            <UserFiltersBar
              search={search}
              onSearchChange={setSearch}
              filters={filters}
              onFiltersChange={updateFilters}
              rowsCount={rows.length}
              totalCount={directoryRows.length}
              linkedTutorId={linkedTutorId}
              disabled={!!linkedTutorId || (isAdminTier && combinePending)}
              searchInputRef={directorySearch}
            />
            {!actionReview.alertActive && sendSetup.error && (
              <InlineNotice tone="error" announcement="alert">
                {localizeError(sendSetup.error)}
              </InlineNotice>
            )}

            {setupInfo && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm">
                <div className="flex items-start justify-between gap-3">
                  <p className="text-slate-700">
                    {setupInfo.emailed
                      ? t("admin.tutors.account.linkEmailed")
                      : t("admin.tutors.account.linkManual")}
                  </p>
                  <button
                    type="button"
                    className="link text-xs"
                    onClick={() => setSetupInfo(null)}
                  >
                    {t("admin.tutors.account.dismiss")}
                  </button>
                </div>
              </div>
            )}
          </Fragment>
        )}

        {/* Mounted unconditionally so appeal admission, acceptedAppeals,
            authorityRevision, and denial cleanup survive directory revocation. */}
        <AccountAppealsSection
          canReadAppeals={canReadAppeals}
          accounts={accounts}
          localizeError={localizeError}
          nameFor={nameFor}
        />

        {!directoryDenied && (
          <>
            <SuspensionNotices
              suspension={suspension}
              actionReviewAlertActive={actionReview.alertActive}
              accountsFetching={accounts.isFetching}
              localizeError={localizeError}
            />
            {!actionReview.alertActive &&
              (assignUsernameApprovalId ? (
                <QueuedApprovalNotice approvalId={assignUsernameApprovalId} />
              ) : (
                assignUsername.error && (
                  <p role="alert" className="text-sm text-red-600">
                    {localizeError(assignUsername.error)}
                  </p>
                )
              ))}
            <QueryFeedback
              hasData={accounts.data !== undefined}
              loading={accounts.data === undefined && !accounts.error}
              error={!!accounts.error && !suspension.suspendRefreshFailed}
              retrying={accounts.isFetching || suspension.suspendRefreshing}
              loadingTitle={t("common.loading")}
              errorTitle={t("uiPatterns.loadFailed")}
              retryLabel={t("uiPatterns.retry")}
              onRetry={() => {
                if (
                  suspension.suspendRefreshFailed ||
                  suspension.suspendUser.error?.data?.code === "CONFLICT" ||
                  suspension.reinstateUser.error?.data?.code === "CONFLICT"
                ) {
                  void suspension.recoverUsersRefresh();
                } else {
                  void accounts.refetch();
                }
              }}
            />
            {accounts.data && accounts.isFetching && !accounts.error && (
              <p role="status" className="muted text-sm">
                {t("common.loading")}
              </p>
            )}
            <UsersTable
              rows={rows}
              hasAccountsData={!!accounts.data}
              linkedTutorId={linkedTutorId}
              linkedTutor={linkedTutor}
              linkedReadReady={linkedReadReady}
              hasQuery={hasDeferredQuery}
              hasClearableFilters={hasDeferredQuery || hasActiveFilters}
              sort={stableSort}
              readOnly={readOnly}
              isAdminTier={isAdminTier}
              canEditProfiles={canEditProfiles}
              sendSetupPending={sendSetup.isPending}
              reinstatePending={suspension.reinstateUser.isPending}
              suspendPending={suspension.suspendUser.isPending}
              suspendRefreshing={suspension.suspendRefreshing}
              suspendRefreshFailed={suspension.suspendRefreshFailed}
              assignUsernamePending={assignUsername.isPending}
              deletionRecoveryBlocked={deletionRecoveryBlocked}
              deletedIds={deletedIds}
              isActionBlocked={isActionBlocked}
              onSendSetup={openSendSetupReview}
              onReinstate={handleReinstate}
              onSuspend={handleSuspend}
              onEditProfile={setEditingProfileId}
              onEditTutor={setEditingTutorId}
              onEditTutee={setEditingTuteeId}
              onAssignUsername={handleAssignUsername}
              onDeleteUser={handleDeleteUser}
              onClearFilters={handleClearDirectoryFilters}
            />
            {/* Errors from the dangerous (dialog-gated) actions surface inside the dialog itself. */}

            {isAdminTier && !readOnly && (
              // Keep an in-flight review owner alive when a new hash focuses a source.
              // Hidden browsing controls return with their existing recovery state.
              <section
                hidden={!!linkedTutorId}
                className="card warning-surface space-y-3 p-4 text-sm"
              >
                <DisclosureSection
                  title={t("admin.interventions.staffCombineSection")}
                  lifetime="mounted"
                >
                  <div className="pt-2">
                    <CombineRecords
                      canApply={isAdminTier}
                      onPendingChange={setCombinePending}
                    />
                  </div>
                </DisclosureSection>
              </section>
            )}
            {isAdminTier && (
              <AccountDeletion
                target={deleteTarget}
                onRecoveryChange={setDeletionRecoveryBlocked}
                onClose={() => setDeleteTarget(null)}
                onDeleted={(id) => {
                  setDeletedIds((previous) => new Set(previous).add(id));
                  setDeleteTarget(null);
                }}
              />
            )}
            {!readOnly && dialog}
            {!readOnly && actionReview.dialog}
          </>
        )}
      </div>
    </UserDetailsHost>
  );
}
