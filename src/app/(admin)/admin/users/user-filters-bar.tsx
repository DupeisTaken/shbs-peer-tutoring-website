"use client";

import type { RefObject } from "react";
import { useTranslations } from "next-intl";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import {
  ActiveFilterChips,
  MultiFilter,
} from "~/app/_components/multi-filter";
import {
  emptyUserFilters,
  isTutorStatusApplicable,
  type UserFilters,
} from "~/lib/user-filters";

const ALL_ROLES = [
  "STUDENT",
  "VIEWER",
  "TUTOR",
  "COORDINATOR",
  "ADMIN",
  "HEAD",
  "CREW",
  "TRANSLATOR",
] as const;
const TUTOR_STATUSES = [
  "ACTIVE",
  "PENDING",
  "GRADUATED",
  "OPTED_OUT",
  "ARCHIVED",
  "TRANSFERRED",
] as const;
const ACCOUNT_STATES = ["registered", "setup", "invited", "none"] as const;

export function UserFiltersBar({
  search,
  onSearchChange,
  filters,
  onFiltersChange,
  rowsCount,
  totalCount,
  scopedCount,
  linkedTutorId,
  disabled,
  searchInputRef,
}: {
  search: string;
  onSearchChange: (value: string) => void;
  filters: UserFilters;
  onFiltersChange: (next: UserFilters) => void;
  rowsCount: number;
  totalCount: number;
  scopedCount: number;
  linkedTutorId: string | null;
  disabled: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
}) {
  const t = useTranslations();

  const roleOptions = [
    ...ALL_ROLES.map((value) => ({
      value,
      label:
        value === "TRANSLATOR"
          ? t("membership.translator")
          : t(`admin.users.roles.${value}`),
    })),
    { value: "__none__", label: t("userMultiFilters.noRole") },
  ];
  const statusApplicable = isTutorStatusApplicable(filters.role);
  const statusOptions = [
    ...TUTOR_STATUSES.map((value) => ({
      value,
      label: t(`admin.tutorStatus.${value}`),
    })),
    { value: "__none__", label: t("userMultiFilters.noTutor") },
  ];
  const accountOptions = ACCOUNT_STATES.map((value) => ({
    value,
    label: t(`usersDirectory.setup.${value}`),
  }));
  const hasActiveFilters =
    filters.role.include.length > 0 ||
    filters.role.exclude.length > 0 ||
    filters.status.include.length > 0 ||
    filters.status.exclude.length > 0 ||
    filters.account.include.length > 0 ||
    filters.account.exclude.length > 0 ||
    filters.showUnverified ||
    filters.showPastTutors;

  return (
    <fieldset
      hidden={!!linkedTutorId}
      disabled={disabled}
      className="card min-w-0 space-y-3 p-4 sm:p-5"
    >
      <section aria-label={t("rosterSearch.label")} className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex min-w-0 flex-[2_1_16rem] items-end gap-2">
            <label className="min-w-0 flex-1">
              <span className="label">{t("rosterSearch.label")}</span>
              <span className="relative mt-1 block">
                <svg
                  aria-hidden="true"
                  viewBox="0 0 20 20"
                  className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="9" cy="9" r="5.5" />
                  <path d="m16 16-3.2-3.2" />
                </svg>
                <input
                  ref={searchInputRef}
                  type="search"
                  className="input control-compact w-full rounded-lg border-slate-200/90 pl-9 shadow-2xs transition-colors hover:border-slate-300 lg:min-h-8 lg:py-1"
                  value={search}
                  onChange={(event) => onSearchChange(event.target.value)}
                  placeholder={t("rosterSearch.placeholder")}
                />
              </span>
            </label>
            {search && (
              <Button
                variant="ghost"
                size="compact"
                onClick={() => onSearchChange("")}
              >
                {t("rosterSearch.clear")}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <p
              role="status"
              className="text-xs font-medium text-slate-500 tabular-nums"
            >
              {t("usersDirectory.count", {
                count: rowsCount,
                total: totalCount,
                hidden: totalCount - rowsCount,
              })}
            </p>
            <Button
              variant="ghost"
              size="compact"
              disabled={!hasActiveFilters}
              onClick={() => onFiltersChange(emptyUserFilters())}
            >
              {t("userMultiFilters.clear")}
            </Button>
          </div>
        </div>
        {!linkedTutorId &&
          search.trim() &&
          rowsCount === 0 &&
          scopedCount > 0 && (
            <p role="status" className="muted">
              {t("rosterSearch.noMatches")}
            </p>
          )}
      </section>

      <div className="relative flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <MultiFilter
            label={t("admin.users.filters.role")}
            options={roleOptions}
            value={filters.role}
            disabled={disabled}
            onChange={(role) => onFiltersChange({ ...filters, role })}
          />
          {statusApplicable && (
            <MultiFilter
              label={t("admin.users.filters.status")}
              options={statusOptions}
              value={filters.status}
              disabled={disabled}
              onChange={(status) => onFiltersChange({ ...filters, status })}
            />
          )}
          <MultiFilter
            label={t("admin.users.filters.account")}
            options={accountOptions}
            value={filters.account}
            disabled={disabled}
            onChange={(account) => onFiltersChange({ ...filters, account })}
          />
        </div>
        <div
          role="group"
          aria-label={t("usersDirectory.visibility")}
          className="flex flex-wrap items-center gap-2"
        >
          <ChoiceButton
            selected={filters.showUnverified}
            onClick={() =>
              onFiltersChange({
                ...filters,
                showUnverified: !filters.showUnverified,
              })
            }
          >
            {t(
              filters.showUnverified
                ? "tuteeHistory.hideUnverified"
                : "tuteeHistory.showUnverified",
            )}
          </ChoiceButton>
          <ChoiceButton
            selected={filters.showPastTutors}
            onClick={() =>
              onFiltersChange({
                ...filters,
                showPastTutors: !filters.showPastTutors,
              })
            }
          >
            {t(
              filters.showPastTutors
                ? "tuteeHistory.hideHistorical"
                : "tuteeHistory.showHistorical",
            )}
          </ChoiceButton>
        </div>
      </div>

      <ActiveFilterChips
        disabled={disabled}
        groups={[
          {
            id: "role",
            label: t("admin.users.filters.role"),
            options: roleOptions,
            value: filters.role,
            onChange: (role) => onFiltersChange({ ...filters, role }),
          },
          ...(statusApplicable
            ? [
                {
                  id: "status",
                  label: t("admin.users.filters.status"),
                  options: statusOptions,
                  value: filters.status,
                  onChange: (status: UserFilters["status"]) =>
                    onFiltersChange({ ...filters, status }),
                },
              ]
            : []),
          {
            id: "account",
            label: t("admin.users.filters.account"),
            options: accountOptions,
            value: filters.account,
            onChange: (account) => onFiltersChange({ ...filters, account }),
          },
        ]}
      />

      {(!filters.showUnverified || !filters.showPastTutors) && (
        <p className="text-xs text-slate-600">
          {t("usersDirectory.visibility")}
        </p>
      )}
    </fieldset>
  );
}
