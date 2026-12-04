"use client";

import { useTranslations } from "next-intl";
import { useId } from "react";
import {
  notificationCategoryGroups,
  type NotificationCategory,
} from "~/lib/notification-categories";
import { Button } from "./ui/button";

export type NotificationPreferenceChoice = {
  category: NotificationCategory;
  badgeEnabled: boolean;
  emailEnabled: boolean;
};
export type NotificationPreferenceAvailability =
  NotificationPreferenceChoice & {
    badgeAvailable: boolean;
    emailEditable: boolean;
    badgeLocked?: boolean;
    emailLocked?: boolean;
    /** Hide role-restricted categories the account does not hold permission for. */
    permitted?: boolean;
  };

/** Desktop rows keep category copy flexible on the left and right-align the
 * badge and email toggles onto two consistent columns across every group card. */
const CATEGORY_ROW_GRID =
  "grid grid-cols-1 gap-3 py-3.5 md:grid-cols-[minmax(0,1fr)_auto] md:items-center md:gap-x-6 md:gap-y-0";
const CHANNEL_CELLS_GRID =
  "grid grid-cols-2 gap-2 md:grid-cols-[8.5rem_4.75rem] md:items-center md:gap-x-3";

/** The same staged, labelled controls serve account settings and the gallery.
 * Availability stays authoritative even while the caller retains a dirty draft. */
export function NotificationPreferenceFields({
  rows,
  choices,
  disabled,
  emailEnabled = true,
  onChange,
  onBatchChange,
}: {
  rows: NotificationPreferenceAvailability[];
  choices: NotificationPreferenceChoice[];
  disabled: boolean;
  /** Whether optional program email is currently enabled. */
  emailEnabled?: boolean;
  onChange: (choice: NotificationPreferenceChoice) => void;
  /** Optional single-step batch update for global and per-group bulk toggles. */
  onBatchChange?: (choices: NotificationPreferenceChoice[]) => void;
}) {
  const t = useTranslations("notificationPreferences");
  const id = useId();

  // Hide options the user does not have permission for rather than showing disabled teasers.
  const visibleRows = rows.filter((row) => {
    if (row.permitted === false) return false;
    if (
      row.permitted === undefined &&
      row.category === "reviews" &&
      emailEnabled &&
      !row.emailEditable &&
      !row.emailLocked
    )
      return false;
    return true;
  });

  const choiceByCategory = new Map(choices.map((item) => [item.category, item]));
  const rowByCategory = new Map(visibleRows.map((row) => [row.category, row]));

  const effectiveChoice = (
    row: NotificationPreferenceAvailability,
  ): NotificationPreferenceChoice =>
    choiceByCategory.get(row.category) ?? {
      category: row.category,
      badgeEnabled: row.badgeEnabled,
      emailEnabled: row.emailEnabled,
    };

  const isBadgeOn = (row: NotificationPreferenceAvailability) =>
    row.badgeAvailable &&
    (row.badgeLocked ? true : effectiveChoice(row).badgeEnabled);

  const isEmailOn = (row: NotificationPreferenceAvailability) =>
    row.emailLocked
      ? true
      : row.emailEditable
        ? effectiveChoice(row).emailEnabled
        : row.emailEnabled;

  const badgeRows = visibleRows.filter((row) => row.badgeAvailable);
  const editableBadgeRows = badgeRows.filter((row) => !row.badgeLocked);
  const editableEmailRows = visibleRows.filter(
    (row) => row.emailEditable && !row.emailLocked,
  );
  const badgesOn = badgeRows.filter(isBadgeOn).length;
  const emailsOn = visibleRows.filter(isEmailOn).length;
  const allEditableBadgesOn =
    editableBadgeRows.length > 0 && editableBadgeRows.every(isBadgeOn);
  const allEditableEmailsOn =
    editableEmailRows.length > 0 && editableEmailRows.every(isEmailOn);

  const updateChannel = (
    targetRows: readonly NotificationPreferenceAvailability[],
    channel: "badgeEnabled" | "emailEnabled",
    value: boolean,
  ) => {
    const targetSet = new Set(targetRows.map((row) => row.category));
    if (targetSet.size === 0) return;
    if (onBatchChange) {
      // Preserve full category array order (including hidden rows untouched) for draft submission.
      const next = rows.map((row) => {
        const current = effectiveChoice(row);
        if (!targetSet.has(row.category)) return current;
        return { ...current, [channel]: value };
      });
      onBatchChange(next);
      return;
    }
    for (const row of targetRows) {
      const current = effectiveChoice(row);
      if (current[channel] !== value) {
        onChange({ ...current, [channel]: value });
      }
    }
  };

  return (
    <div className="min-w-0 space-y-4">
      {/* Live summary and right-aligned global quick toggles. */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/80 px-4 py-3">
        <p className="text-sm font-medium text-slate-700">
          {t("summary", {
            badgesOn,
            badgesTotal: badgeRows.length,
            emailsOn,
            emailsTotal: visibleRows.length,
          })}
        </p>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            size="compact"
            className="text-xs"
            disabled={disabled || editableBadgeRows.length === 0}
            onClick={() =>
              updateChannel(
                editableBadgeRows,
                "badgeEnabled",
                !allEditableBadgesOn,
              )
            }
          >
            {t(allEditableBadgesOn ? "allBadgesOff" : "allBadgesOn")}
          </Button>
          <Button
            size="compact"
            className="text-xs"
            disabled={disabled || editableEmailRows.length === 0}
            onClick={() =>
              updateChannel(
                editableEmailRows,
                "emailEnabled",
                !allEditableEmailsOn,
              )
            }
          >
            {t(allEditableEmailsOn ? "allEmailsOff" : "allEmailsOn")}
          </Button>
        </div>
      </div>

      <div className="space-y-4">
        {notificationCategoryGroups.map((group) => {
          const groupRows = group.categories
            .map((category) => rowByCategory.get(category))
            .filter(
              (row): row is NotificationPreferenceAvailability =>
                row !== undefined,
            );
          if (groupRows.length === 0) return null;
          const groupHeadingId = `${id}-group-${group.id}`;
          const groupTitle = t(`groups.${group.id}.title`);

          return (
            <section
              key={group.id}
              aria-labelledby={groupHeadingId}
              className="overflow-hidden rounded-xl border border-slate-200 bg-white"
            >
              <div className="border-b border-slate-100 bg-slate-50/70 px-4 py-3">
                <h3
                  id={groupHeadingId}
                  className="text-sm font-semibold text-slate-900"
                >
                  {groupTitle}
                </h3>
                <p className="mt-0.5 text-xs text-slate-600">
                  {t(`groups.${group.id}.description`)}
                </p>
              </div>

              <div className="min-w-0 divide-y divide-slate-100 px-4">
                {groupRows.map((row) => {
                  const choice = effectiveChoice(row);
                  const category = t(`categories.${row.category}`);
                  const badgeDisabled = disabled || row.badgeLocked;
                  const emailDisabled =
                    disabled || !row.emailEditable || row.emailLocked;

                  return (
                    <div key={row.category} className={CATEGORY_ROW_GRID}>
                      <div className="min-w-0 break-words">
                        <p className="text-sm font-semibold text-slate-900">
                          {category}
                        </p>
                        <p className="mt-1 text-sm text-slate-600">
                          {t(`descriptions.${row.category}`)}
                        </p>
                      </div>
                      <div
                        role="group"
                        aria-label={category}
                        className={CHANNEL_CELLS_GRID}
                      >
                        {row.badgeAvailable ? (
                          <label
                            title={row.badgeLocked ? t("locked") : undefined}
                            className={`relative flex min-h-11 min-w-0 items-center gap-2 rounded-md text-sm text-slate-800 md:justify-end ${badgeDisabled ? "cursor-not-allowed" : "cursor-pointer"}`}
                          >
                            <input
                              type="checkbox"
                              className={`${row.badgeLocked ? "checkbox-required" : "accent-accent-600"} h-4 w-4 shrink-0`}
                              disabled={badgeDisabled}
                              aria-label={t("badgeFor", { category })}
                              aria-describedby={
                                row.badgeLocked
                                  ? `${id}-${row.category}-badge-required`
                                  : undefined
                              }
                              checked={
                                row.badgeLocked ? true : choice.badgeEnabled
                              }
                              onChange={(event) =>
                                onChange({
                                  ...choice,
                                  badgeEnabled: event.target.checked,
                                })
                              }
                            />
                            <span className="min-w-0 break-words">
                              <span>{t("badge")}</span>
                              {row.badgeLocked && (
                                <span
                                  id={`${id}-${row.category}-badge-required`}
                                  className="sr-only"
                                >
                                  {t("locked")}
                                </span>
                              )}
                            </span>
                          </label>
                        ) : (
                          <div className="flex min-h-11 items-center md:justify-end">
                            <span className="badge-slate">
                              {t("emailOnly")}
                            </span>
                          </div>
                        )}
                        <label
                          title={row.emailLocked ? t("locked") : undefined}
                          className={`relative flex min-h-11 min-w-0 items-center gap-2 rounded-md text-sm text-slate-800 md:justify-end ${emailDisabled ? "cursor-not-allowed" : "cursor-pointer"}`}
                        >
                          <input
                            type="checkbox"
                            className={`${row.emailLocked ? "checkbox-required" : "accent-accent-600"} h-4 w-4 shrink-0`}
                            disabled={emailDisabled}
                            aria-label={t("emailFor", { category })}
                            aria-describedby={
                              row.emailLocked
                                ? `${id}-${row.category}-email-required`
                                : undefined
                            }
                            checked={
                              row.emailLocked
                                ? true
                                : row.emailEditable
                                  ? choice.emailEnabled
                                  : row.emailEnabled
                            }
                            onChange={(event) =>
                              onChange({
                                ...choice,
                                emailEnabled: event.target.checked,
                              })
                            }
                          />
                          <span className="min-w-0 break-words">
                            <span>{t("email")}</span>
                            {row.emailLocked && (
                              <span
                                id={`${id}-${row.category}-email-required`}
                                className="sr-only"
                              >
                                {t("locked")}
                              </span>
                            )}
                          </span>
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
