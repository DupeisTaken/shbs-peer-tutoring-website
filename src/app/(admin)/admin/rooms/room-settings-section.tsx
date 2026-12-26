"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import type { useActionReview } from "~/app/_components/ui/action-review";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { queuedApprovalId } from "~/lib/approval-outcome";
import {
  COMPACT_CLASS,
  CONTROL_CLASS,
  type Feedback,
  type Room,
  type WriteError,
} from "./types";

/** Keeps rename CAS snapshot, `roomsVersion` sync, and reload guards cohesive
 * while staying mounted in RoomCard above `{open && ...}` so collapsing never
 * discards a dirty rename draft or conflict recovery state. */
export function useRoomRename({
  room,
  roomsVersion,
  otherBusy,
  reviewBlocked,
  onChanged,
  onReloadRooms,
  onFeedback,
  onError,
}: {
  room: Room;
  roomsVersion: number;
  otherBusy: boolean;
  reviewBlocked: boolean;
  onChanged: () => Promise<unknown>;
  onReloadRooms: () => Promise<Room[]>;
  onFeedback: (feedback: Feedback) => void;
  onError: (error: WriteError) => void;
}) {
  const t = useTranslations("admin.rooms");
  const [preSaveSync, setPreSaveSync] = useState<{
    propName: string;
    version: number;
  } | null>(null);
  const [nameBaseline, setNameBaseline] = useState(room.name);
  const [name, setName] = useState(room.name);
  const [renameConflict, setRenameConflict] = useState(false);
  const [renameRefreshing, setRenameRefreshing] = useState(false);
  const [reloadingName, setReloadingName] = useState(false);
  const [renameReloadFailedVersion, setRenameReloadFailedVersion] = useState<
    number | null
  >(null);
  const pendingRenameRef = useRef<{
    committed: string;
    fromProp: string;
    fromVersion: number;
  } | null>(null);
  const renameAdmittedRef = useRef(false);
  const reloadNameInFlightRef = useRef(false);

  const rename = api.admin.updateRoom.useMutation({
    onSuccess: async () => {
      const pending = pendingRenameRef.current;
      pendingRenameRef.current = null;
      setRenameConflict(false);
      setRenameReloadFailedVersion(null);
      if (pending !== null) {
        setPreSaveSync({
          propName: pending.fromProp,
          version: pending.fromVersion,
        });
        setNameBaseline(pending.committed);
        setName(pending.committed);
      }
      onFeedback({ message: t("saved") });
      setRenameRefreshing(true);
      try {
        await onChanged();
      } catch {
        // Refresh errors surface via the parent rooms query alert without replaying the rename.
      } finally {
        renameAdmittedRef.current = false;
        setRenameRefreshing(false);
      }
    },
    onError: (error: WriteError) => {
      pendingRenameRef.current = null;
      renameAdmittedRef.current = false;
      if (!error.data?.approvalId && error.data?.code === "CONFLICT") {
        setRenameConflict(true);
        setRenameReloadFailedVersion(null);
        return;
      }
      onError(error);
    },
  });

  const busy = otherBusy || rename.isPending;
  const nameDirty = name !== nameBaseline;
  if (
    preSaveSync !== null &&
    (room.name !== preSaveSync.propName || roomsVersion !== preSaveSync.version)
  ) {
    setPreSaveSync(null);
  }
  const waitingForPostSaveProp =
    preSaveSync !== null &&
    room.name === preSaveSync.propName &&
    roomsVersion === preSaveSync.version;
  if (
    !waitingForPostSaveProp &&
    !nameDirty &&
    !renameConflict &&
    !rename.isPending &&
    !renameRefreshing &&
    room.name !== nameBaseline
  ) {
    setNameBaseline(room.name);
    setName(room.name);
  }

  if (
    renameReloadFailedVersion !== null &&
    roomsVersion !== renameReloadFailedVersion
  ) {
    setRenameReloadFailedVersion(null);
  }
  const renameReloadFailed =
    renameReloadFailedVersion !== null &&
    roomsVersion === renameReloadFailedVersion;

  const reloadRoomName = async () => {
    if (
      busy ||
      renameRefreshing ||
      reloadingName ||
      reviewBlocked ||
      renameAdmittedRef.current ||
      reloadNameInFlightRef.current
    )
      return;
    const preReloadPropName = room.name;
    const preReloadVersion = roomsVersion;
    reloadNameInFlightRef.current = true;
    setReloadingName(true);
    setRenameReloadFailedVersion(null);
    try {
      const latestRooms = await onReloadRooms();
      const latest = latestRooms.find((entry) => entry.id === room.id);
      if (latest) {
        setPreSaveSync(
          latest.name === preReloadPropName
            ? null
            : { propName: preReloadPropName, version: preReloadVersion },
        );
        setNameBaseline(latest.name);
        setName(latest.name);
      }
      setRenameConflict(false);
      onFeedback(null);
      rename.reset?.();
    } catch {
      setRenameReloadFailedVersion(preReloadVersion);
    } finally {
      reloadNameInFlightRef.current = false;
      setReloadingName(false);
    }
  };

  const submitRename = () => {
    const trimmed = name.trim();
    if (
      busy ||
      renameRefreshing ||
      reloadingName ||
      reviewBlocked ||
      renameAdmittedRef.current ||
      reloadNameInFlightRef.current ||
      !trimmed ||
      trimmed === nameBaseline
    )
      return;
    onFeedback(null);
    setRenameReloadFailedVersion(null);
    renameAdmittedRef.current = true;
    pendingRenameRef.current = {
      committed: trimmed,
      fromProp: room.name,
      fromVersion: roomsVersion,
    };
    rename.mutate({
      id: room.id,
      name: trimmed,
      expectedName: nameBaseline,
    });
  };

  return {
    name,
    setName,
    nameBaseline,
    renamePending: rename.isPending,
    renameConflict,
    renameRefreshing,
    reloadingName,
    renameReloadFailed,
    reloadRoomName,
    submitRename,
  };
}

export function RoomSettingsSection({
  regionId,
  room,
  coordinator,
  busy,
  feedbackError,
  review,
  renameState,
  onDeleteRoom,
  onDeleted,
}: {
  regionId: string;
  room: Room;
  coordinator: boolean;
  busy: boolean;
  feedbackError: boolean;
  review: ReturnType<typeof useActionReview>;
  renameState: ReturnType<typeof useRoomRename>;
  onDeleteRoom: () => Promise<unknown>;
  onDeleted: () => Promise<unknown>;
}) {
  const t = useTranslations("admin.rooms");
  const validationText = useTranslations("formValidation");
  const recovery = useTranslations("managementRecovery");
  const errorRecovery = useTranslations("errorRecovery");
  const academics = useTranslations("academics");
  const {
    formRef: renameFormRef,
    attempted: renameAttempted,
    markAttempted: markRenameAttempted,
    resetValidation: resetRenameValidation,
  } = useFormValidation<HTMLFormElement>();
  const {
    name,
    setName,
    nameBaseline,
    renameConflict,
    renameRefreshing,
    reloadingName,
    renameReloadFailed,
    reloadRoomName,
    submitRename,
  } = renameState;
  const blocked = review.blocked(room.id);
  const renameDisabled = busy || renameRefreshing || reloadingName || blocked;

  return (
    <details className="border-t border-slate-200 pt-3">
      <summary
        className={`cursor-pointer content-center text-sm text-slate-600 ${COMPACT_CLASS}`}
      >
        {t("roomSettings")}
      </summary>
      <form
        ref={renameFormRef}
        noValidate
        className="mt-3 flex flex-wrap items-start gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const trimmed = name.trim();
          if (renameDisabled || trimmed === nameBaseline) return;
          if (!trimmed) {
            markRenameAttempted();
            return;
          }
          resetRenameValidation();
          submitRename();
        }}
      >
        <div className="min-w-0 flex-1">
          <label className="block min-w-0 text-sm font-medium">
            {t("colName")}
            <input
              className={`input mt-1 ${CONTROL_CLASS}`}
              value={name}
              aria-invalid={renameAttempted && !name.trim() ? true : undefined}
              aria-describedby={
                renameAttempted && !name.trim()
                  ? `${regionId}-rename-error`
                  : undefined
              }
              disabled={renameDisabled}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </label>
          <FieldError id={`${regionId}-rename-error`}>
            {renameAttempted && !name.trim()
              ? validationText("enterName")
              : null}
          </FieldError>
        </div>
        <button
          type="submit"
          className={`btn-secondary mt-6 ${CONTROL_CLASS}`}
          disabled={renameDisabled || name.trim() === nameBaseline}
        >
          {coordinator ? t("requestRename") : t("renameRoom")}
        </button>
        <button
          type="button"
          className={`btn-ghost mt-6 text-red-700 ${CONTROL_CLASS}`}
          disabled={busy || blocked}
          onClick={() =>
            review.open({
              key: room.id,
              title: t("confirmDeleteRoom", { name: room.name }),
              description: t(
                coordinator ? "deleteRequestConsequence" : "deleteConsequence",
              ),
              confirmLabel: coordinator ? t("submitRequest") : t("deleteRoom"),
              commit: onDeleteRoom,
              refresh: onDeleted,
              approvalId: queuedApprovalId,
            })
          }
        >
          {coordinator ? t("requestDeleteRoom") : t("deleteRoom")}
        </button>
      </form>
      {renameConflict && (
        <div className="mt-3 space-y-2">
          <InlineNotice
            tone="warning"
            announcement={feedbackError ? "status" : "alert"}
            action={
              <Button
                size="compact"
                disabled={renameDisabled}
                onClick={() => void reloadRoomName()}
              >
                {academics("reload")}
              </Button>
            }
          >
            {errorRecovery("conflict")}
          </InlineNotice>
          {renameReloadFailed && (
            <p role="alert" className="text-sm text-red-600">
              {recovery("refreshFailed", { section: t("title") })}
            </p>
          )}
        </div>
      )}
    </details>
  );
}
