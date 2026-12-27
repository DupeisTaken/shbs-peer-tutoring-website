"use client";

import { memo } from "react";
import { useTranslations } from "next-intl";
import type { RouterOutputs } from "~/trpc/react";
import { tutorDirectoryAnchor } from "~/lib/tutor-directory-link";
import { accountMembership } from "~/lib/account-membership";
import { participantNameLabel } from "~/app/_components/participant-name";
import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { SortHeader, type Sort } from "~/app/_components/sortable";
import {
  SummaryTable,
  TableAction,
  TableActions,
} from "~/app/_components/ui/summary-table";
import { TutorDetailsButton } from "~/app/_components/tutor-details";
import { UserDetails } from "./user-details";
import { LoginSetup, MembershipBadges } from "./presentation";

export type UserDirectoryRow =
  RouterOutputs["admin"]["accounts"]["rows"][number];
export type LinkedTutorDestination =
  UserDirectoryRow["tutorDestinations"][number];

export const UsersTable = memo(function UsersTable({
  rows,
  hasAccountsData,
  linkedTutorId,
  linkedTutor,
  linkedReadReady,
  hasQuery,
  hasClearableFilters,
  sort,
  readOnly,
  isAdminTier,
  canEditProfiles,
  sendSetupPending,
  reinstatePending,
  suspendPending,
  suspendRefreshing,
  suspendRefreshFailed,
  assignUsernamePending,
  deletionRecoveryBlocked,
  deletedIds,
  isActionBlocked,
  onSendSetup,
  onReinstate,
  onSuspend,
  onEditProfile,
  onEditTutor,
  onEditTutee,
  onAssignUsername,
  onDeleteUser,
  onClearFilters,
}: {
  rows: readonly UserDirectoryRow[];
  hasAccountsData: boolean;
  linkedTutorId: string | null;
  linkedTutor: LinkedTutorDestination | undefined;
  linkedReadReady: boolean;
  hasQuery: boolean;
  hasClearableFilters: boolean;
  sort: Sort;
  readOnly: boolean;
  isAdminTier: boolean;
  canEditProfiles: boolean;
  sendSetupPending: boolean;
  reinstatePending: boolean;
  suspendPending: boolean;
  suspendRefreshing: boolean;
  suspendRefreshFailed: boolean;
  assignUsernamePending: boolean;
  deletionRecoveryBlocked: boolean;
  deletedIds: ReadonlySet<string>;
  isActionBlocked: (key: string) => boolean;
  onSendSetup: (tutorId: string) => void;
  onReinstate: (row: UserDirectoryRow) => void;
  onSuspend: (row: UserDirectoryRow) => Promise<void>;
  onEditProfile: (userId: string | null) => void;
  onEditTutor: (tutorId: string | null) => void;
  onEditTutee: (tuteeId: string | null) => void;
  onAssignUsername: (row: UserDirectoryRow) => void;
  onDeleteUser: (row: UserDirectoryRow) => void;
  onClearFilters: () => void;
}) {
  const t = useTranslations();
  const unnamed = t("participantNames.unnamed");
  const hidden = !!linkedTutorId;

  return (
    <>
      <div className="card" hidden={!linkedTutorId}>
        <SummaryTable label={t("admin.users.title")}>
          <thead>
            <tr>
              <SortHeader sort={sort} sortKey="name">
                {t("admin.users.columns.user")}
              </SortHeader>
              <SortHeader sort={sort} sortKey="account">
                {t("usersDirectory.loginSetup")}
              </SortHeader>
              <SortHeader sort={sort} sortKey="role">
                {t(
                  linkedTutorId
                    ? "usersDirectory.lifecycle"
                    : "usersDirectory.rolesParticipation",
                )}
              </SortHeader>
              <th scope="col" className="table-actions-heading">
                {t("tablePatterns.actions")}
              </th>
            </tr>
          </thead>
          <tbody>
            {/* This source-only view deliberately has no group login/profile actions.
                Both details and setup are bound to the incoming immutable Tutor ID. */}
            {linkedTutor && (
              <tr
                id={tutorDirectoryAnchor(linkedTutor.tutorId)}
                className="bg-accent-50"
              >
                <td>
                  <p className="font-medium text-slate-900">
                    {participantNameLabel(
                      linkedTutor.name,
                      linkedTutor.username,
                      unnamed,
                    )}
                  </p>
                  {linkedTutor.username && (
                    <p className="muted text-xs" translate="no">
                      @{linkedTutor.username}
                    </p>
                  )}
                </td>
                <td className="max-w-56 min-w-32">
                  {linkedTutor.account === null ? (
                    <p className="text-sm text-slate-700">
                      {t("usersDirectory.retainedBy", {
                        name: participantNameLabel(
                          linkedTutor.retainedOwnerName,
                          undefined,
                          unnamed,
                        ),
                      })}
                    </p>
                  ) : (
                    <LoginSetup
                      account={linkedTutor.account}
                      suspended={linkedTutor.suspended}
                    />
                  )}
                </td>
                <td className="min-w-32">
                  <span className="badge-slate">
                    {t(`usersDirectory.status.${linkedTutor.status}`)}
                  </span>
                </td>
                <TableActions>
                  {/* A read-only source reader belongs to one exact selection;
                      history navigation dismisses it rather than replacing its subject. */}
                  <TutorDetailsButton
                    key={linkedTutor.tutorId}
                    tutorId={linkedTutor.tutorId}
                    name={linkedTutor.name}
                    username={linkedTutor.username}
                  />
                  {!readOnly &&
                    (linkedTutor.account === "setup" ||
                      (linkedTutor.account === "none" && isAdminTier)) && (
                      <TableAction
                        disabled={
                          !linkedReadReady ||
                          !linkedTutor.hasEmail ||
                          sendSetupPending ||
                          isActionBlocked(`send-setup:${linkedTutor.tutorId}`)
                        }
                        title={
                          !linkedTutor.hasEmail
                            ? t("admin.tutors.account.needEmail")
                            : undefined
                        }
                        onClick={() => onSendSetup(linkedTutor.tutorId)}
                      >
                        {t("admin.tutors.account.sendSetup")}
                      </TableAction>
                    )}
                  {!readOnly &&
                    linkedTutor.account === "none" &&
                    !isAdminTier && (
                      <span className="muted max-w-56 text-xs">
                        {t("usersDirectory.setupHeadRequired")}
                      </span>
                    )}
                </TableActions>
              </tr>
            )}
            {!linkedTutor && (
              <tr>
                <td colSpan={4} className="text-slate-500">
                  {t(hasAccountsData ? "admin.users.empty" : "common.loading")}
                </td>
              </tr>
            )}
          </tbody>
        </SummaryTable>
      </div>
      {/* Hash navigation hides browsing. The route-owned details portal stays
          available, and source reveal waits for it to release focus. */}
      <div className="card" hidden={hidden}>
        <SummaryTable label={t("admin.users.title")}>
          <thead>
            <tr>
              <SortHeader sort={sort} sortKey="name">
                {t("admin.users.columns.user")}
              </SortHeader>
              <SortHeader sort={sort} sortKey="account">
                {t("usersDirectory.loginSetup")}
              </SortHeader>
              <SortHeader sort={sort} sortKey="role">
                {t("usersDirectory.rolesParticipation")}
              </SortHeader>
              <th scope="col" className="table-actions-heading">
                {t("tablePatterns.actions")}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((u) => {
              const key =
                u.personId ??
                u.userId ??
                (u.tutorId ? `tutor-${u.tutorId}` : `tutee-${u.tuteeId}`);
              return (
                <tr
                  key={key}
                  id={
                    !hidden && u.tutorId
                      ? tutorDirectoryAnchor(u.tutorId)
                      : undefined
                  }
                >
                  {/* Identity contains names and the handle; all row actions live in the last column. */}
                  <td>
                    <div className="leading-tight">
                      <p className="font-medium text-slate-900">
                        {participantNameLabel(u.name, u.username, unnamed)}
                      </p>
                      {/* Omit the handle line when unassigned so single-line names stay vertically centered with row badges. */}
                      {(u.username ?? u.tutor?.username) && (
                        <p className="muted text-xs" translate="no">
                          @{u.username ?? u.tutor?.username}
                        </p>
                      )}
                      {u.identityReviewRequired && (
                        <p className="mt-1 text-xs text-amber-800">
                          {t("combineRecords.reviewRequired")}
                        </p>
                      )}
                    </div>
                  </td>

                  <td className="max-w-56 min-w-32">
                    <LoginSetup account={u.account} suspended={u.suspended} />
                  </td>
                  {/* Measured 68px mobile columns fragmented Chinese role labels.
                      Keep readable columns inside the existing local scroll region. */}
                  <td className="max-w-56 min-w-40">
                    <MembershipBadges membership={accountMembership(u)} />
                  </td>

                  {/* Contact/profile actions stay available to permitted staff. Only deletion is head-only. */}
                  <TableActions>
                    <UserDetails row={u} />
                    {/* Registered accounts recover access themselves; only unfinished tutor logins are provisioned. */}
                    {!readOnly &&
                      u.tutorId &&
                      (u.account === "setup" ||
                        (u.account === "none" && isAdminTier)) && (
                        <TableAction
                          disabled={
                            !u.tutorHasEmail ||
                            sendSetupPending ||
                            isActionBlocked(`send-setup:${u.tutorId}`)
                          }
                          title={
                            !u.tutorHasEmail
                              ? t("admin.tutors.account.needEmail")
                              : undefined
                          }
                          onClick={() => u.tutorId && onSendSetup(u.tutorId)}
                        >
                          {t("admin.tutors.account.sendSetup")}
                        </TableAction>
                      )}
                    {!readOnly &&
                      u.tutorId &&
                      u.account === "none" &&
                      !isAdminTier && (
                        <span className="muted max-w-56 text-xs">
                          {t("usersDirectory.setupHeadRequired")}
                        </span>
                      )}
                    {!readOnly &&
                      !u.tutorId &&
                      u.role === "VIEWER" &&
                      u.userId &&
                      !u.isSelf &&
                      (u.suspended ? (
                        <TableAction
                          disabled={
                            reinstatePending ||
                            suspendRefreshing ||
                            suspendRefreshFailed ||
                            isActionBlocked(`reinstate:${u.userId}`)
                          }
                          onClick={() => onReinstate(u)}
                        >
                          {isAdminTier
                            ? t("admin.users.reinstate")
                            : t("approvals.requestAdmin")}
                        </TableAction>
                      ) : (
                        <TableAction
                          variant="danger"
                          disabled={
                            suspendPending ||
                            suspendRefreshing ||
                            suspendRefreshFailed
                          }
                          onClick={() => void onSuspend(u)}
                        >
                          {t("admin.users.suspend")}
                        </TableAction>
                      ))}
                    {canEditProfiles && u.userId && (
                      <TableAction onClick={() => onEditProfile(u.userId)}>
                        {t("accountProfile.editProfile")}
                      </TableAction>
                    )}
                    {canEditProfiles && !u.userId && u.tutorId && (
                      <TableAction onClick={() => onEditTutor(u.tutorId)}>
                        {t("accountProfile.editProfile")}
                      </TableAction>
                    )}
                    {canEditProfiles &&
                      !u.userId &&
                      !u.tutorId &&
                      u.tuteeId && (
                        <TableAction onClick={() => onEditTutee(u.tuteeId)}>
                          {t("accountProfile.editProfile")}
                        </TableAction>
                      )}
                    {isAdminTier &&
                      u.userId &&
                      u.role === "STUDENT" &&
                      u.emailVerifiedAt &&
                      !u.username && (
                        <TableAction
                          disabled={
                            assignUsernamePending ||
                            isActionBlocked(`username:${u.userId}`)
                          }
                          onClick={() => onAssignUsername(u)}
                        >
                          {t("identityUsername.assign")}
                        </TableAction>
                      )}
                    {isAdminTier &&
                    u.userId &&
                    !u.isSelf &&
                    u.role !== "HEAD" ? (
                      <TableAction
                        variant="danger"
                        disabled={
                          deletionRecoveryBlocked || deletedIds.has(u.userId)
                        }
                        onClick={() => onDeleteUser(u)}
                      >
                        {t("admin.users.delete")}
                      </TableAction>
                    ) : null}
                  </TableActions>
                </tr>
              );
            })}
            {hasAccountsData && rows.length === 0 && !linkedTutor && (
              <tr>
                <td colSpan={4}>
                  <StatePanel
                    kind="empty"
                    title={
                      hasQuery
                        ? t("rosterSearch.noMatches")
                        : t("admin.users.empty")
                    }
                    action={
                      hasClearableFilters ? (
                        <Button size="compact" onClick={onClearFilters}>
                          {t("userMultiFilters.clear")}
                        </Button>
                      ) : undefined
                    }
                  />
                </td>
              </tr>
            )}
          </tbody>
        </SummaryTable>
      </div>
    </>
  );
});
