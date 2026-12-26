"use client";

import { useMemo } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { accountMembership } from "~/lib/account-membership";
import type { ClientErrorLike } from "~/lib/client-error-message";
import { AccountProfileEditor } from "~/app/_components/account-profile-editor";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { TuteeEditor } from "~/app/_components/tutee-editor";
import { TutorProfileEditor } from "~/app/_components/tutor-profile-editor";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import type { UserDirectoryRow } from "./users-table";

export function DirectoryEditors({
  canEditProfiles,
  isAdminTier,
  isHead,
  editingProfileId,
  editingTutorId,
  editingTuteeId,
  accountsRows,
  localizeError,
  onCloseProfile,
  onCloseTutor,
  onCloseTutee,
}: {
  canEditProfiles: boolean;
  isAdminTier: boolean;
  isHead: boolean;
  editingProfileId: string | null;
  editingTutorId: string | null;
  editingTuteeId: string | null;
  accountsRows: readonly UserDirectoryRow[] | undefined;
  localizeError: (err: ClientErrorLike) => string;
  onCloseProfile: () => void;
  onCloseTutor: () => void;
  onCloseTutee: () => void;
}) {
  const t = useTranslations();
  // Fetch the full roster record only when staff open an unlinked profile.
  const tutorProfiles = api.admin.tutors.useQuery(undefined, {
    enabled: !!editingTutorId,
  });
  const editingTutor = useMemo(
    () =>
      editingTutorId
        ? tutorProfiles.data?.find((row) => row.id === editingTutorId)
        : undefined,
    [tutorProfiles.data, editingTutorId],
  );
  const editingProfile = useMemo(
    () =>
      editingProfileId
        ? accountsRows?.find((row) => row.userId === editingProfileId)
        : undefined,
    [accountsRows, editingProfileId],
  );

  return (
    <>
      {canEditProfiles && editingTuteeId && (
        <DirectoryTuteeEditor
          tuteeId={editingTuteeId}
          canApply={isAdminTier}
          onClose={onCloseTutee}
        />
      )}
      {canEditProfiles && editingTutor && !editingTutor.user && (
        <TutorProfileEditor
          key={editingTutor.id}
          row={editingTutor}
          canEditUsername={isAdminTier}
          canApply={isAdminTier}
          onClose={onCloseTutor}
        />
      )}
      {editingTutorId && (
        <QueryFeedback
          hasData={tutorProfiles.data !== undefined}
          loading={tutorProfiles.isLoading}
          error={!!tutorProfiles.error}
          retrying={tutorProfiles.isFetching}
          loadingTitle={t("common.loading")}
          errorTitle={
            tutorProfiles.error
              ? localizeError(tutorProfiles.error)
              : t("uiPatterns.loadFailed")
          }
          retryLabel={t("uiPatterns.retry")}
          onRetry={() => void tutorProfiles.refetch()}
        />
      )}
      {canEditProfiles &&
        editingProfile?.userId &&
        editingProfile.profileVersion !== null && (
          <AccountProfileEditor
            key={editingProfile.userId}
            profile={{
              userId: editingProfile.userId,
              username: editingProfile.username,
              name: editingProfile.name,
              firstName: editingProfile.firstName,
              lastName: editingProfile.lastName,
              preferredName: editingProfile.preferredName,
              legacyName: editingProfile.legacyName,
              alternativeNames: editingProfile.alternativeNames,
              profileVersion: editingProfile.profileVersion,
            }}
            membership={accountMembership(editingProfile)}
            canPropose
            canApply={isAdminTier}
            isHead={isHead}
            onClose={onCloseProfile}
          />
        )}
    </>
  );
}

/** Only an opened accountless enrollment editor loads its full roster evidence. */
function DirectoryTuteeEditor({
  tuteeId,
  canApply,
  onClose,
}: {
  tuteeId: string;
  canApply: boolean;
  onClose: () => void;
}) {
  const t = useTranslations();
  const records = api.admin.tutees.useQuery();
  const record = records.data?.find((row) => row.id === tuteeId);
  if (record)
    return (
      <TuteeEditor
        row={record}
        canApply={canApply}
        historyPermissions={
          canApply
            ? { canLink: true, canCorrectOwnership: canApply }
            : undefined
        }
        onClose={onClose}
      />
    );
  return (
    <ProfileDialog title={t("accountProfile.editProfile")} onClose={onClose}>
      <QueryFeedback
        hasData={records.data !== undefined}
        loading={records.isLoading}
        error={!!records.error}
        retrying={records.isFetching}
        loadingTitle={t("common.loading")}
        errorTitle={t("uiPatterns.loadFailed")}
        retryLabel={t("uiPatterns.retry")}
        onRetry={() => void records.refetch()}
      />
      {records.data && !record && <p>{t("tuteeHistory.HISTORY_NOT_FOUND")}</p>}
    </ProfileDialog>
  );
}
