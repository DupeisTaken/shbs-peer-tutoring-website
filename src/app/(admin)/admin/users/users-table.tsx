"use client";

import { useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import type { useActionReview } from "~/app/_components/ui/action-review";
import { tutorDirectoryAnchor } from "~/lib/tutor-directory-link";
import { accountMembership } from "~/lib/account-membership";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { SortHeader, type Sort } from "~/app/_components/sortable";
import {
  SummaryTable,
  TableAction,
  TableActions,
} from "~/app/_components/ui/summary-table";
import { TutorDetailsButton } from "~/app/_components/tutor-details";
import { UserDetails } from "./user-details";
import { LoginSetup, MembershipBadges } from "./presentation";
import type { useUserSuspension } from "./use-user-suspension";

export type UserDirectoryRow =
  RouterOutputs["admin"]["accounts"]["rows"][number];
export type LinkedTutorDestination =
  UserDirectoryRow["tutorDestinations"][number];

export function UsersTable({
  rows,
  hasAccountsData,
  linkedTutorId,
  linkedTutor,
  linkedReadReady,
  sort,
  readOnly,
  isAdminTier,
  canEditProfiles,
  sendSetupPending,
  assignUsernamePending,
  deletionRecoveryBlocked,
  deletedIds,
  actionReview,
  suspension,
  nameFor,
  onSendSetup,
  onEditProfile,
  onEditTutor,
  onEditTutee,
  onAssignUsername,
  onDeleteTarget,
}: {
  rows: UserDirectoryRow[];
  hasAccountsData: boolean;
  linkedTutorId: string | null;
  linkedTutor: LinkedTutorDestination | undefined;
  linkedReadReady: boolean;
  sort: Sort;
  readOnly: boolean;
  isAdminTier: boolean;
  canEditProfiles: boolean;
  sendSetupPending: boolean;
  assignUsernamePending: boolean;
  deletionRecoveryBlocked: boolean;
  deletedIds: ReadonlySet<string>;
  actionReview: ReturnType<typeof useActionReview>;
  suspension: ReturnType<typeof useUserSuspension>;
  nameFor: (name: string | null | undefined, username?: string | null) => string;
  onSendSetup: (tutorId: string) => void;
  onEditProfile: (userId: string) => void;
  onEditTutor: (tutorId: string) => void;
  onEditTutee: (tuteeId: string) => void;
  onAssignUsername: (userId: string) => Promise<unknown>;
  onDeleteTarget: (target: { id: string; name: string }) => void;
}) {
  const t = useTranslations();
  const utils = api.useUtils();
  const {
    suspendUser,
    reinstateUser,
    suspendRefreshing,
    suspendRefreshFailed,
    openReinstateReview,
    requestSuspend,
  } = suspension;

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
              <th className="table-actions-heading">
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
                    {nameFor(linkedTutor.name, linkedTutor.username)}
                  </p>
                  {linkedTutor.username && (
                    <p className="muted text-xs">@{linkedTutor.username}</p>
                  )}
                </td>
                <td className="max-w-56 min-w-32">
                  {linkedTutor.account === null ? (
                    <p className="text-sm text-slate-700">
                      {t("usersDirectory.retainedBy", {
                        name: nameFor(linkedTutor.retainedOwnerName),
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
                          actionReview.blocked(
                            `send-setup:${linkedTutor.tutorId}`,
                          )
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
      <div className="card" hidden={!!linkedTutorId}>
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
              <th className="table-actions-heading">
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
                    !linkedTutorId && u.tutorId
                      ? tutorDirectoryAnchor(u.tutorId)
                      : undefined
                  }
                >
                  {/* Identity contains names and the handle; all row actions live in the last column. */}
                  <td>
                    <div className="leading-tight">
                      <p className="font-medium text-slate-900">
                        {nameFor(u.name, u.username)}
                      </p>
                      {/* Omit the handle line when unassigned so single-line names stay vertically centered with row badges. */}
                      {(u.username ?? u.tutor?.username) && (
                        <p className="muted text-xs">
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
                            actionReview.blocked(`send-setup:${u.tutorId}`)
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
                            reinstateUser.isPending ||
                            suspendRefreshing ||
                            suspendRefreshFailed ||
                            actionReview.blocked(`reinstate:${u.userId}`)
                          }
                          onClick={() => {
                            if (u.userId)
                              openReinstateReview(u.userId, u.profileVersion);
                          }}
                        >
                          {isAdminTier
                            ? t("admin.users.reinstate")
                            : t("approvals.requestAdmin")}
                        </TableAction>
                      ) : (
                        <TableAction
                          variant="danger"
                          disabled={
                            suspendUser.isPending ||
                            suspendRefreshing ||
                            suspendRefreshFailed
                          }
                          onClick={() => {
                            if (u.userId)
                              void requestSuspend(u.userId, u.profileVersion);
                          }}
                        >
                          {t("admin.users.suspend")}
                        </TableAction>
                      ))}
                    {canEditProfiles && u.userId && (
                      <TableAction
                        onClick={() => {
                          if (u.userId) onEditProfile(u.userId);
                        }}
                      >
                        {t("accountProfile.editProfile")}
                      </TableAction>
                    )}
                    {canEditProfiles && !u.userId && u.tutorId && (
                      <TableAction
                        onClick={() => {
                          if (u.tutorId) onEditTutor(u.tutorId);
                        }}
                      >
                        {t("accountProfile.editProfile")}
                      </TableAction>
                    )}
                    {canEditProfiles &&
                      !u.userId &&
                      !u.tutorId &&
                      u.tuteeId && (
                        <TableAction
                          onClick={() => {
                            if (u.tuteeId) onEditTutee(u.tuteeId);
                          }}
                        >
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
                            actionReview.blocked(`username:${u.userId}`)
                          }
                          onClick={() => {
                            const userId = u.userId;
                            if (!userId) return;
                            actionReview.open({
                              key: `username:${userId}`,
                              title: t("identityUsername.assignTitle", {
                                name: nameFor(u.name, u.username),
                              }),
                              description: t("identityUsername.assignHelp"),
                              confirmLabel: t("identityUsername.assign"),
                              confirmVariant: "primary",
                              tone: "warning",
                              approvalId: queuedApprovalId,
                              commit: () => onAssignUsername(userId),
                              refresh: () =>
                                settleRefreshes([
                                  () =>
                                    invalidateAndReport(utils.admin.accounts),
                                  () => invalidateAndReport(utils.account.me),
                                ]),
                            });
                          }}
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
                        onClick={() => {
                          const userId = u.userId;
                          if (!userId) return;
                          onDeleteTarget({
                            id: userId,
                            name: nameFor(u.name, u.username),
                          });
                        }}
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
                <td colSpan={4} className="text-slate-500">
                  {t("admin.users.empty")}
                </td>
              </tr>
            )}
          </tbody>
        </SummaryTable>
      </div>
    </>
  );
}
