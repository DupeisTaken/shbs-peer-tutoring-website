"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { minToHm } from "~/lib/time";
import type { summarizeRoomCatalogSlots } from "~/lib/room-schedule-summary";
import {
  COMPACT_CLASS,
  CONTROL_CLASS,
  type AvailabilityDraft,
} from "./types";

export function RoomAvailabilitySection({
  roomId,
  readOnly,
  coordinator,
  busy,
  currentRestrict,
  currentAllowedIds,
  availDirty,
  draftSlotSummary,
  shortDay,
  onChangeDraft,
  onClearFeedback,
  onSave,
  onCancel,
}: {
  roomId: string;
  readOnly: boolean;
  coordinator: boolean;
  busy: boolean;
  currentRestrict: boolean;
  currentAllowedIds: string[];
  availDirty: boolean;
  draftSlotSummary: ReturnType<typeof summarizeRoomCatalogSlots>;
  shortDay: (day: number) => string;
  onChangeDraft: (draft: AvailabilityDraft) => void;
  onClearFeedback: () => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations("admin.rooms");
  const allowedSet = new Set(currentAllowedIds);

  return (
    <section className="space-y-3" aria-label={t("availableSlotsTitle")}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="font-semibold text-slate-900">
            {t("availableSlotsTitle")}
          </h3>
          {!readOnly && (
            <Link
              href="/admin/time-slots"
              className={`link inline-flex items-center text-sm ${COMPACT_CLASS}`}
            >
              {t("manageTimeSlots")}
            </Link>
          )}
        </div>
        <fieldset
          disabled={readOnly || busy}
          className="flex flex-wrap items-center gap-x-4 gap-y-1"
        >
          <label className="flex min-h-11 items-center gap-2 text-sm font-medium text-slate-800 lg:min-h-8">
            <input
              type="radio"
              name={`room-slot-mode-${roomId}`}
              checked={!currentRestrict}
              onChange={() => {
                onClearFeedback();
                onChangeDraft({
                  restrictToAllowedSlots: false,
                  allowedSlotIds: currentAllowedIds,
                });
              }}
            />
            {t("allSlotsOption")}
          </label>
          <label className="flex min-h-11 items-center gap-2 text-sm font-medium text-slate-800 lg:min-h-8">
            <input
              type="radio"
              name={`room-slot-mode-${roomId}`}
              checked={currentRestrict}
              onChange={() => {
                onClearFeedback();
                onChangeDraft({
                  restrictToAllowedSlots: true,
                  allowedSlotIds: currentAllowedIds,
                });
              }}
            />
            {t("selectedSlotsOption")}
          </label>
        </fieldset>
      </div>

      {!currentRestrict ? (
        draftSlotSummary.visibleSlots.length > 0 ? (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {draftSlotSummary.visibleSlots.map(
                ({ slot, blocked, reasons }) => {
                  const blockedText = reasons.length
                    ? t("slotBlockedWithReason", {
                        reason: reasons.join(", "),
                      })
                    : t("slotBlockedBadge");
                  const pillContent = (
                    <>
                      <span
                        className={
                          blocked
                            ? "font-medium line-through decoration-slate-400"
                            : "font-medium"
                        }
                      >
                        {slot.label}
                      </span>
                      <span className="text-slate-600 tabular-nums">
                        {shortDay(slot.dayOfWeek)} {minToHm(slot.startMin)}–
                        {minToHm(slot.endMin)}
                      </span>
                      {blocked && (
                        <span className="rounded bg-slate-200/80 px-1.5 py-0.5 text-[11px] font-medium text-slate-700">
                          {blockedText}
                        </span>
                      )}
                    </>
                  );
                  const pillClass = `inline-flex flex-wrap items-center gap-1.5 rounded-md border px-2.5 py-1 text-left text-xs ${
                    blocked
                      ? "border-slate-200 bg-slate-100 text-slate-600"
                      : "border-slate-200 bg-white text-slate-800"
                  }`;
                  if (readOnly) {
                    return (
                      <span
                        key={slot.id}
                        data-slot-state={blocked ? "blocked" : "open"}
                        className={pillClass}
                      >
                        {pillContent}
                      </span>
                    );
                  }
                  return (
                    <button
                      key={slot.id}
                      type="button"
                      disabled={busy}
                      data-slot-state={blocked ? "blocked" : "open"}
                      className={`${pillClass} ${COMPACT_CLASS} cursor-pointer transition-colors hover:border-accent-400 hover:bg-accent-50/40`}
                      onClick={() => {
                        onClearFeedback();
                        // Clicking a slot in "All catalog time slots" mode immediately switches to
                        // custom slot selection with all other active slots kept enabled.
                        onChangeDraft({
                          restrictToAllowedSlots: true,
                          allowedSlotIds: draftSlotSummary.visibleSlots
                            .filter((entry) => entry.slot.id !== slot.id)
                            .map((entry) => entry.slot.id),
                        });
                      }}
                    >
                      {pillContent}
                    </button>
                  );
                },
              )}
            </div>
            <div className="space-y-0.5 text-xs text-slate-600">
              {draftSlotSummary.blockedCount > 0 && (
                <p>
                  {t("filteredByBlocksHint", {
                    count: draftSlotSummary.blockedCount,
                  })}
                </p>
              )}
              {!readOnly && <p>{t("toggleSlotAvailability")}</p>}
            </div>
          </div>
        ) : (
          <p className="text-sm text-slate-600">{t("noCatalogSlots")}</p>
        )
      ) : (
        <fieldset
          disabled={readOnly || busy}
          className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3"
        >
          {!readOnly && draftSlotSummary.visibleSlots.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-slate-600">
                {t("selectedSlotsSummary", {
                  selected: currentAllowedIds.length,
                  total: draftSlotSummary.visibleSlots.length,
                })}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={`btn-secondary btn-sm ${COMPACT_CLASS}`}
                  disabled={busy}
                  onClick={() =>
                    onChangeDraft({
                      restrictToAllowedSlots: true,
                      allowedSlotIds: draftSlotSummary.visibleSlots.map(
                        (entry) => entry.slot.id,
                      ),
                    })
                  }
                >
                  {t("selectAllSlots")}
                </button>
                <button
                  type="button"
                  className={`btn-ghost btn-sm ${COMPACT_CLASS}`}
                  disabled={busy}
                  onClick={() =>
                    onChangeDraft({
                      restrictToAllowedSlots: true,
                      allowedSlotIds: [],
                    })
                  }
                >
                  {t("clearAllSlots")}
                </button>
              </div>
            </div>
          )}
          {draftSlotSummary.visibleSlots.length === 0 ? (
            <p className="text-sm text-slate-600">{t("noCatalogSlots")}</p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {draftSlotSummary.visibleSlots.map(
                ({ slot, blocked, reasons }) => {
                  const checked = allowedSet.has(slot.id);
                  const blockedText = reasons.length
                    ? t("slotBlockedWithReason", {
                        reason: reasons.join(", "),
                      })
                    : t("slotBlockedBadge");
                  return (
                    <label
                      key={slot.id}
                      data-slot-state={blocked ? "blocked" : "open"}
                      className={`flex min-h-11 items-start gap-2 rounded-md border px-3 py-2 text-sm ${
                        blocked
                          ? "border-slate-200 bg-slate-100 text-slate-600"
                          : "border-slate-200 bg-white text-slate-800"
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={checked}
                        onChange={(event) => {
                          const next = event.target.checked
                            ? [...new Set([...currentAllowedIds, slot.id])]
                            : currentAllowedIds.filter((id) => id !== slot.id);
                          onChangeDraft({
                            restrictToAllowedSlots: true,
                            allowedSlotIds: next,
                          });
                        }}
                      />
                      <span className="min-w-0 space-y-0.5 break-words">
                        <span className="block">
                          <span
                            className={
                              blocked
                                ? "font-medium line-through decoration-slate-400"
                                : "font-medium"
                            }
                          >
                            {slot.label}
                          </span>{" "}
                          <span className="text-slate-600 tabular-nums">
                            {shortDay(slot.dayOfWeek)} {minToHm(slot.startMin)}–
                            {minToHm(slot.endMin)}
                          </span>
                        </span>
                        {blocked && (
                          <span className="inline-block rounded bg-slate-200/80 px-1.5 py-0.5 text-xs font-medium text-slate-700">
                            {blockedText}
                          </span>
                        )}
                      </span>
                    </label>
                  );
                },
              )}
            </div>
          )}
          {draftSlotSummary.blockedCount > 0 && (
            <p className="text-xs text-slate-600">
              {t("filteredByBlocksHint", {
                count: draftSlotSummary.blockedCount,
              })}
            </p>
          )}
        </fieldset>
      )}

      {!readOnly && availDirty && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={`btn-primary ${CONTROL_CLASS}`}
            disabled={busy}
            onClick={onSave}
          >
            {busy
              ? t("saving")
              : coordinator
                ? t("submitRequest")
                : t("saveAvailability")}
          </button>
          <button
            type="button"
            className={`btn-secondary ${CONTROL_CLASS}`}
            disabled={busy}
            onClick={onCancel}
          >
            {t("cancel")}
          </button>
        </div>
      )}
    </section>
  );
}
