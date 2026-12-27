"use client";

import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { formatWeekday, hmToMin, minToHm } from "~/lib/time";
import { DisclosureIcon } from "~/app/_components/icons";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import type { useActionReview } from "~/app/_components/ui/action-review";
import {
  groupRoomBlocksByDay,
  groupRoomBlocksByReason,
  summarizeRoomCatalogSlots,
} from "~/lib/room-schedule-summary";
import { RoomAvailabilitySection } from "./room-availability-section";
import { RoomBlocksSection } from "./room-blocks-section";
import { RoomSettingsSection, useRoomRename } from "./room-settings-section";
import {
  CONTROL_CLASS,
  EMPTY_BLOCK_DRAFT,
  type AvailabilityDraft,
  type Block,
  type CatalogSlot,
  type Draft,
  type Feedback,
  type Room,
  type WriteError,
} from "./types";

/** A single editor per room preserves drafts on failure and across collapse.
 * A queued proposal is feedback only: it never changes the live blocked periods. */
export function RoomCard({
  room,
  roomsVersion,
  slots,
  sharedCounts,
  readOnly,
  coordinator,
  onChanged,
  onDeleted,
  onReloadRooms,
  review,
  orderControls,
}: {
  room: Room;
  roomsVersion: number;
  slots: CatalogSlot[];
  sharedCounts: ReadonlyMap<string, number>;
  readOnly: boolean;
  coordinator: boolean;
  onChanged: () => Promise<unknown>;
  onDeleted: () => Promise<unknown>;
  onReloadRooms: () => Promise<Room[]>;
  review: ReturnType<typeof useActionReview>;
  orderControls?: ReactNode;
}) {
  const rootT = useTranslations();
  const t = useTranslations("admin.rooms");
  const format = useFormatter();
  const locale = useSafeLocale();
  const regionId = useId();
  const [open, setOpen] = useState(false);
  const [viewMode, setViewMode] = useState<"reason" | "day">("reason");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(
    {},
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [availDraft, setAvailDraft] = useState<AvailabilityDraft | null>(null);
  const [removing, setRemoving] = useState<Block | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const savedRestrict = room.restrictToAllowedSlots ?? false;
  const savedAllowedIds = (room.allowedSlots ?? []).map(
    (entry) => entry.slotId,
  );
  const currentRestrict = availDraft?.restrictToAllowedSlots ?? savedRestrict;
  const currentAllowedIds = availDraft?.allowedSlotIds ?? savedAllowedIds;
  const availDirty =
    availDraft !== null &&
    (availDraft.restrictToAllowedSlots !== savedRestrict ||
      [...new Set(availDraft.allowedSlotIds)].sort().join(",") !==
        [...new Set(savedAllowedIds)].sort().join(","));

  const savedSlotSummary = useMemo(
    () => summarizeRoomCatalogSlots(room, slots),
    [room, slots],
  );
  const draftSlotSummary = useMemo(
    () =>
      summarizeRoomCatalogSlots(room, slots, {
        restrictToAllowedSlots: currentRestrict,
        allowedSlotIds: currentAllowedIds,
      }),
    [room, slots, currentRestrict, currentAllowedIds],
  );
  const reasonGroups = useMemo(
    () => groupRoomBlocksByReason(room.unavailabilities, sharedCounts),
    [room.unavailabilities, sharedCounts],
  );
  const dayGroups = useMemo(
    () => groupRoomBlocksByDay(room.unavailabilities),
    [room.unavailabilities],
  );

  const shortDay = (day: number) => formatWeekday(day, locale);
  const dayName = (day: number) =>
    format.dateTime(new Date(Date.UTC(2026, 0, 4 + day)), {
      weekday: "long",
      timeZone: "UTC",
    });
  const writeAdmittedRef = useRef(false);
  const onError = (error: WriteError) => {
    writeAdmittedRef.current = false;
    setFeedback(
      error.data?.approvalId
        ? { message: t("queued"), requestId: error.data.approvalId }
        : {
            message: localizeClientError(
              error,
              locale,
              formatClientError(error, (key) => rootT(key)),
            ),
            error: true,
          },
    );
  };
  const onSuccess = async () => {
    try {
      setDraft(null);
      setAvailDraft(null);
      setRemoving(null);
      setFeedback({ message: t("saved") });
      await onChanged();
    } finally {
      writeAdmittedRef.current = false;
    }
  };
  const onSettled = () => {
    writeAdmittedRef.current = false;
  };
  const updateAvailability = api.admin.updateRoomAvailability.useMutation({
    onSuccess,
    onError,
    onSettled,
  });
  const add = api.admin.createRoomUnavailability.useMutation({
    onSuccess,
    onError,
    onSettled,
  });
  const edit = api.admin.updateRoomUnavailability.useMutation({
    onSuccess,
    onError,
    onSettled,
  });
  const remove = api.admin.deleteRoomUnavailability.useMutation({
    onSuccess,
    onError,
    onSettled,
  });
  const deleteRoom = api.admin.deleteRoom.useMutation();
  const otherBusy =
    updateAvailability.isPending ||
    add.isPending ||
    edit.isPending ||
    remove.isPending ||
    deleteRoom.isPending;
  const renameState = useRoomRename({
    room,
    roomsVersion,
    otherBusy,
    reviewBlocked: review.blocked(room.id),
    onChanged,
    onReloadRooms,
    onFeedback: setFeedback,
    onError,
  });
  const busy = otherBusy || renameState.renamePending;

  const begin = (block?: Block) => {
    setRemoving(null);
    setFeedback(null);
    setDraft(
      block
        ? {
            id: block.id,
            dayOfWeek: block.dayOfWeek,
            start: minToHm(block.startMin),
            end: minToHm(block.endMin),
            reason: block.reason ?? "",
          }
        : { ...EMPTY_BLOCK_DRAFT },
    );
  };

  return (
    <article className="card overflow-hidden p-0" aria-label={room.name}>
      <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
        <div className="max-w-full min-w-0 space-y-1">
          <h2 className="text-lg font-semibold [overflow-wrap:anywhere] text-slate-900">
            {room.name}
          </h2>
          <p className="text-sm text-slate-600">
            <span>
              {savedRestrict
                ? t("allowedSlotCount", { count: savedAllowedIds.length })
                : t("allSlotsAllowed")}
            </span>
            {savedSlotSummary.activeTotal > 0 && (
              <>
                <span aria-hidden="true"> · </span>
                <span className="tabular-nums">
                  {t("openSlotSummary", {
                    open: savedSlotSummary.openCount,
                    total: savedSlotSummary.activeTotal,
                  })}
                </span>
              </>
            )}
            <span aria-hidden="true"> · </span>
            <span>
              {room.unavailabilities.length
                ? t("blockCount", { count: room.unavailabilities.length })
                : t("noBlocks")}
            </span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {orderControls}
          <button
            type="button"
            className={`btn-secondary gap-2 ${CONTROL_CLASS}`}
            aria-expanded={open}
            aria-controls={open ? regionId : undefined}
            onClick={() => setOpen(!open)}
          >
            <DisclosureIcon open={open} />
            {open
              ? t("hidePeriods")
              : readOnly
                ? t("viewPeriods")
                : t("editDetails")}
          </button>
        </div>
      </div>

      {open && (
        <div
          id={regionId}
          className="space-y-5 border-t border-slate-200 p-4 sm:p-5"
        >
          <RoomAvailabilitySection
            roomId={room.id}
            readOnly={readOnly}
            coordinator={coordinator}
            busy={busy}
            currentRestrict={currentRestrict}
            currentAllowedIds={currentAllowedIds}
            availDirty={availDirty}
            draftSlotSummary={draftSlotSummary}
            shortDay={shortDay}
            onChangeDraft={setAvailDraft}
            onClearFeedback={() => setFeedback(null)}
            onSave={() => {
              if (writeAdmittedRef.current || busy) return;
              writeAdmittedRef.current = true;
              setFeedback(null);
              updateAvailability.mutate({
                roomId: room.id,
                restrictToAllowedSlots: currentRestrict,
                allowedSlotIds: currentRestrict ? currentAllowedIds : [],
              });
            }}
            onCancel={() => {
              setAvailDraft(null);
              setFeedback(null);
            }}
          />

          <RoomBlocksSection
            regionId={regionId}
            unavailabilities={room.unavailabilities}
            reasonGroups={reasonGroups}
            dayGroups={dayGroups}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            expandedGroups={expandedGroups}
            onToggleGroup={(key) =>
              setExpandedGroups((prev) => ({
                ...prev,
                [key]: !prev[key],
              }))
            }
            draft={draft}
            onDraftChange={setDraft}
            removing={removing}
            onRemovingChange={setRemoving}
            feedback={feedback}
            onFeedbackChange={setFeedback}
            readOnly={readOnly}
            coordinator={coordinator}
            busy={busy}
            isWritePending={() => writeAdmittedRef.current || busy}
            shortDay={shortDay}
            dayName={dayName}
            onBegin={begin}
            onSaveDraft={(nextDraft) => {
              if (writeAdmittedRef.current || busy) return;
              const input = {
                dayOfWeek: nextDraft.dayOfWeek,
                startMin: hmToMin(nextDraft.start),
                endMin: hmToMin(nextDraft.end),
                reason: nextDraft.reason.trim(),
              };
              writeAdmittedRef.current = true;
              if (nextDraft.id) edit.mutate({ id: nextDraft.id, ...input });
              else add.mutate({ roomId: room.id, ...input });
            }}
            onConfirmRemove={(blockId) => {
              if (writeAdmittedRef.current || busy) return;
              writeAdmittedRef.current = true;
              remove.mutate({ id: blockId });
            }}
          />

          {!readOnly && (
            <RoomSettingsSection
              regionId={regionId}
              room={room}
              coordinator={coordinator}
              busy={busy}
              feedbackError={!!feedback?.error}
              review={review}
              renameState={renameState}
              onDeleteRoom={() => deleteRoom.mutateAsync({ id: room.id })}
              onDeleted={onDeleted}
            />
          )}
        </div>
      )}
    </article>
  );
}
