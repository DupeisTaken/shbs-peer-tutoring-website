"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import * as nextIntl from "next-intl";
import { ScrollCueContainer } from "./scroll-cue-container";

const readLocale: () => string = (() => {
  try {
    return typeof nextIntl.useLocale === "function"
      ? nextIntl.useLocale
      : () => "en";
  } catch {
    return () => "en";
  }
})();

function useSafeLocale(): string {
  try {
    return readLocale();
  } catch {
    return "en";
  }
}

export type CheckboxListboxOption = {
  value: string;
  label: string;
  description?: string;
  group?: string;
  disabled?: boolean;
};

export type CheckboxListboxLabels = {
  selectedCount: (count: number) => string;
  clear: string;
  searchPlaceholder: string;
  searchLabel: string;
  selectedOnly: string;
  noMatches: string;
  removeItem: (label: string) => string;
  moreSelected: (count: number) => string;
};

const DEFAULT_LABELS: CheckboxListboxLabels = {
  selectedCount: (count) => `${count} selected`,
  clear: "Clear",
  searchPlaceholder: "Filter options…",
  searchLabel: "Filter options",
  selectedOnly: "Selected only",
  noMatches: "No options match this filter.",
  removeItem: (label) => `Remove ${label}`,
  moreSelected: (count) => `+${count} more`,
};

const LOCALIZED_DEFAULT_LABELS: Record<string, CheckboxListboxLabels> = {
  en: DEFAULT_LABELS,
  zh: {
    selectedCount: (count) => `已选 ${count} 项`,
    clear: "清空",
    searchPlaceholder: "筛选选项…",
    searchLabel: "筛选选项",
    selectedOnly: "仅看已选",
    noMatches: "没有符合此筛选条件的选项。",
    removeItem: (label) => `移除 ${label}`,
    moreSelected: (count) => `另有 ${count} 项`,
  },
  es: {
    selectedCount: (count) => `${count} seleccionados`,
    clear: "Limpiar",
    searchPlaceholder: "Filtrar opciones…",
    searchLabel: "Filtrar opciones",
    selectedOnly: "Solo seleccionados",
    noMatches: "Ninguna opción coincide con este filtro.",
    removeItem: (label) => `Quitar ${label}`,
    moreSelected: (count) => `+${count} más`,
  },
  fr: {
    selectedCount: (count) => `${count} sélectionnés`,
    clear: "Effacer",
    searchPlaceholder: "Filtrer les options…",
    searchLabel: "Filtrer les options",
    selectedOnly: "Sélection uniquement",
    noMatches: "Aucune option ne correspond à ce filtre.",
    removeItem: (label) => `Retirer ${label}`,
    moreSelected: (count) => `+${count} autres`,
  },
  de: {
    selectedCount: (count) => `${count} ausgewählt`,
    clear: "Leeren",
    searchPlaceholder: "Optionen filtern…",
    searchLabel: "Optionen filtern",
    selectedOnly: "Nur ausgewählte",
    noMatches: "Keine Optionen entsprechen diesem Filter.",
    removeItem: (label) => `${label} entfernen`,
    moreSelected: (count) => `+${count} weitere`,
  },
  ja: {
    selectedCount: (count) => `${count}件選択済み`,
    clear: "クリア",
    searchPlaceholder: "項目を絞り込む…",
    searchLabel: "項目を絞り込む",
    selectedOnly: "選択済みのみ",
    noMatches: "この条件に一致する項目はありません。",
    removeItem: (label) => `${label}を外す`,
    moreSelected: (count) => `他${count}件`,
  },
  ko: {
    selectedCount: (count) => `${count}개 선택됨`,
    clear: "지우기",
    searchPlaceholder: "항목 필터링…",
    searchLabel: "항목 필터링",
    selectedOnly: "선택 항목만",
    noMatches: "이 필터와 일치하는 항목이 없습니다.",
    removeItem: (label) => `${label} 제거`,
    moreSelected: (count) => `외 ${count}개`,
  },
  el: {
    selectedCount: (count) => `${count} επιλεγμένα`,
    clear: "Καθαρισμός",
    searchPlaceholder: "Φιλτράρισμα επιλογών…",
    searchLabel: "Φιλτράρισμα επιλογών",
    selectedOnly: "Μόνο επιλεγμένα",
    noMatches: "Καμία επιλογή δεν ταιριάζει με αυτό το φίλτρο.",
    removeItem: (label) => `Αφαίρεση ${label}`,
    moreSelected: (count) => `+${count} ακόμη`,
  },
};

function defaultLabelsForLocale(locale: string): CheckboxListboxLabels {
  const base = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "en";
  return LOCALIZED_DEFAULT_LABELS[base] ?? DEFAULT_LABELS;
}

type PendingFocusRecovery =
  | { kind: "chip"; preferredValues: string[] }
  | { kind: "checkbox"; preferredValues: string[] }
  | { kind: "clear" };

function CheckboxListboxRow({
  option,
  checked,
  disabled,
  invalid,
  onToggle,
}: {
  option: CheckboxListboxOption;
  checked: boolean;
  disabled: boolean;
  invalid: boolean;
  onToggle: (optionValue: string, source?: "checkbox" | "chip") => void;
}) {
  const rowDisabled = disabled || Boolean(option.disabled);
  return (
    <label
      className={`flex min-h-11 items-start gap-2.5 px-3 py-2 text-sm transition-colors lg:min-h-9 ${
        rowDisabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"
      } ${
        checked
          ? "bg-accent-50/60 font-medium text-slate-900"
          : "bg-white text-slate-700 hover:bg-slate-50"
      }`}
    >
      <input
        type="checkbox"
        data-option-value={option.value}
        checked={checked}
        disabled={rowDisabled}
        aria-invalid={invalid || undefined}
        onChange={() => onToggle(option.value, "checkbox")}
        className="accent-accent-600 mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300"
      />
      <span className="min-w-0 flex-1 break-words">
        <span className="block leading-5">{option.label}</span>
        {option.description && (
          <span className="mt-0.5 block text-xs font-normal text-slate-600">
            {option.description}
          </span>
        )}
      </span>
    </label>
  );
}

/**
 * Accessible multi-select listbox built on native checkboxes inside a bounded
 * scrollable container — replacing raw `<select multiple>` (which relies on
 * Ctrl/Cmd-click and renders unfocused selected rows as gray stripes).
 *
 * For long option sets (default >= 8 items), automatically enables local search,
 * a "Selected only" toggle, and a removable selected-items summary so hidden
 * selections stay visible and are never cleared by filtering.
 */
export function CheckboxListbox({
  label,
  options,
  value,
  onChange,
  disabled = false,
  invalid = false,
  describedBy,
  searchable,
  searchableThreshold = 8,
  maxVisibleSummary = 4,
  labels,
  className = "",
}: {
  label: string;
  options: CheckboxListboxOption[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  /** Force search/selected-only controls on or off; defaults to `options.length >= searchableThreshold`. */
  searchable?: boolean;
  searchableThreshold?: number;
  maxVisibleSummary?: number;
  labels?: Partial<CheckboxListboxLabels>;
  className?: string;
}) {
  const locale = useSafeLocale();
  const [query, setQuery] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const pendingFocusRef = useRef<PendingFocusRecovery | null>(null);
  const baseId = useId();
  const searchId = `${baseId}-search`;
  const copy = { ...defaultLabelsForLocale(locale), ...labels };

  const searchInputRef = useRef<HTMLInputElement>(null);
  const selectedOnlyRef = useRef<HTMLButtonElement>(null);
  const chipRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const listRef = useRef<HTMLDivElement>(null);
  const setChipRef = useCallback(
    (optionValue: string, node: HTMLButtonElement | null) => {
      if (node) chipRefs.current.set(optionValue, node);
      else chipRefs.current.delete(optionValue);
    },
    [],
  );

  const selectedSet = useMemo(() => new Set(value), [value]);
  const optionByValue = useMemo(
    () => new Map(options.map((opt) => [opt.value, opt])),
    [options],
  );
  const showToolbar = searchable ?? options.length >= searchableThreshold;

  const selectedOptions = useMemo(
    () =>
      value
        .map((id) => optionByValue.get(id))
        .filter((opt): opt is CheckboxListboxOption => Boolean(opt)),
    [optionByValue, value],
  );

  const clearableCount = useMemo(
    () => selectedOptions.filter((opt) => !opt.disabled).length,
    [selectedOptions],
  );

  const visibleOptions = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return options.filter((opt) => {
      if (selectedOnly && !selectedSet.has(opt.value)) return false;
      if (!needle) return true;
      return (
        opt.label.toLocaleLowerCase().includes(needle) ||
        (opt.description?.toLocaleLowerCase().includes(needle) ?? false) ||
        (opt.group?.toLocaleLowerCase().includes(needle) ?? false)
      );
    });
  }, [options, query, selectedOnly, selectedSet]);

  const groupedVisibleOptions = useMemo(() => {
    const sections: Array<{
      group: string | null;
      items: CheckboxListboxOption[];
    }> = [];
    for (const opt of visibleOptions) {
      const trimmedGroup = opt.group?.trim() ?? "";
      const groupName = trimmedGroup.length > 0 ? trimmedGroup : null;
      const last = sections[sections.length - 1];
      if (last?.group === groupName) {
        last.items.push(opt);
      } else {
        sections.push({ group: groupName, items: [opt] });
      }
    }
    return sections;
  }, [visibleOptions]);

  const visibleSummary = selectedOptions.slice(0, maxVisibleSummary);
  const overflowCount = Math.max(
    0,
    selectedOptions.length - visibleSummary.length,
  );
  const hasGroups = visibleOptions.some((opt) => Boolean(opt.group));

  useEffect(() => {
    const pendingFocus = pendingFocusRef.current;
    if (!pendingFocus) return;
    pendingFocusRef.current = null;

    const findCheckbox = (optionValue: string) => {
      const container = listRef.current;
      if (!container) return null;
      for (const input of container.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"][data-option-value]',
      )) {
        if (input.dataset.optionValue === optionValue) return input;
      }
      return null;
    };

    const focusFallback = () => {
      if (searchInputRef.current && !searchInputRef.current.disabled) {
        searchInputRef.current.focus();
        return;
      }
      if (selectedOnlyRef.current && !selectedOnlyRef.current.disabled) {
        selectedOnlyRef.current.focus();
        return;
      }
      for (const opt of visibleOptions) {
        const cb = findCheckbox(opt.value);
        if (cb && !cb.disabled) {
          cb.focus();
          return;
        }
      }
    };

    if (pendingFocus.kind === "chip") {
      for (const candidateValue of pendingFocus.preferredValues) {
        if (!selectedSet.has(candidateValue)) continue;
        const chip = chipRefs.current.get(candidateValue);
        if (chip && !chip.disabled) {
          chip.focus();
          return;
        }
      }
      focusFallback();
      return;
    }

    if (pendingFocus.kind === "checkbox") {
      for (const candidateValue of pendingFocus.preferredValues) {
        const cb = findCheckbox(candidateValue);
        if (cb && !cb.disabled) {
          cb.focus();
          return;
        }
      }
      if (selectedOnlyRef.current && !selectedOnlyRef.current.disabled) {
        selectedOnlyRef.current.focus();
        return;
      }
      focusFallback();
      return;
    }

    focusFallback();
  }, [selectedSet, visibleOptions]);

  const toggle = (
    optionValue: string,
    source: "checkbox" | "chip" = "checkbox",
  ) => {
    if (disabled || optionByValue.get(optionValue)?.disabled) return;
    if (selectedSet.has(optionValue)) {
      if (source === "chip") {
        const idx = visibleSummary.findIndex((o) => o.value === optionValue);
        const preferredValues: string[] = [];
        const remaining = selectedOptions.filter(
          (o) => o.value !== optionValue && !o.disabled,
        );
        if (idx >= 0) {
          const next = remaining[idx];
          const prev = remaining[idx - 1];
          if (next) preferredValues.push(next.value);
          if (prev) preferredValues.push(prev.value);
        }
        for (const item of remaining) {
          if (!preferredValues.includes(item.value)) {
            preferredValues.push(item.value);
          }
        }
        pendingFocusRef.current = { kind: "chip", preferredValues };
      } else if (selectedOnly) {
        const idx = visibleOptions.findIndex((o) => o.value === optionValue);
        const remaining = visibleOptions.filter(
          (o) => o.value !== optionValue && !o.disabled,
        );
        const preferredValues: string[] = [];
        if (idx >= 0) {
          const next = remaining[idx];
          const prev = remaining[idx - 1];
          if (next) preferredValues.push(next.value);
          if (prev) preferredValues.push(prev.value);
        }
        for (const item of remaining) {
          if (!preferredValues.includes(item.value)) {
            preferredValues.push(item.value);
          }
        }
        pendingFocusRef.current = { kind: "checkbox", preferredValues };
      }
      onChange(value.filter((item) => item !== optionValue));
    } else {
      onChange([...value, optionValue]);
    }
  };

  return (
    <fieldset
      disabled={disabled}
      aria-describedby={describedBy}
      data-invalid={invalid ? "true" : undefined}
      className={`min-w-0 space-y-1.5 ${className}`}
    >
      <legend className="label">{label}</legend>

      <div
        className={`overflow-hidden rounded-lg border bg-white shadow-sm transition-colors ${
          invalid
            ? "border-red-500 ring-1 ring-red-500/20"
            : disabled
              ? "border-slate-200 bg-slate-50"
              : "border-slate-300"
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/90 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span
              role="status"
              className={`inline-flex items-center rounded-full border border-transparent px-2 py-0.5 text-xs font-semibold forced-colors:border-[CanvasText] ${
                selectedOptions.length > 0
                  ? "bg-accent-50 text-accent-800"
                  : "bg-slate-200/70 text-slate-600"
              }`}
            >
              {copy.selectedCount(selectedOptions.length)}
            </span>
            {showToolbar && (
              <button
                ref={selectedOnlyRef}
                type="button"
                aria-pressed={selectedOnly}
                disabled={disabled}
                onClick={() => setSelectedOnly((current) => !current)}
                className={`focus-visible:ring-accent-500 inline-flex min-h-11 items-center rounded-md border px-2 text-xs font-medium transition focus-visible:ring-2 focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-7 ${
                  selectedOnly
                    ? "border-accent-500 bg-accent-50 text-accent-800 forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText] forced-colors:focus-visible:outline-[CanvasText]"
                    : "border-slate-300 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                }`}
              >
                {copy.selectedOnly}
              </button>
            )}
          </div>
          {clearableCount > 0 && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                const preserved = value.filter(
                  (id) => optionByValue.get(id)?.disabled === true,
                );
                pendingFocusRef.current = { kind: "clear" };
                onChange(preserved);
                setSelectedOnly(false);
              }}
              className="link inline-flex min-h-11 items-center px-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-7"
            >
              {copy.clear}
            </button>
          )}
        </div>

        {showToolbar && (
          <div className="border-b border-slate-200 bg-white px-2.5 py-2">
            <label htmlFor={searchId} className="sr-only">
              {copy.searchLabel}
            </label>
            <input
              ref={searchInputRef}
              id={searchId}
              type="search"
              value={query}
              disabled={disabled}
              data-invalid-focus-target={
                visibleOptions.length === 0 ? "true" : undefined
              }
              placeholder={copy.searchPlaceholder}
              onChange={(event) => setQuery(event.target.value)}
              className="input control-compact w-full"
            />
          </div>
        )}

        {showToolbar && selectedOptions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 bg-slate-50/50 px-3 py-2">
            {visibleSummary.map((opt) => (
              <button
                key={opt.value}
                ref={(node) => setChipRef(opt.value, node)}
                type="button"
                disabled={disabled || opt.disabled}
                aria-label={copy.removeItem(opt.label)}
                onClick={() => toggle(opt.value, "chip")}
                className="bg-accent-50 text-accent-800 border-accent-200 hover:bg-accent-100 focus-visible:ring-accent-500 inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition focus-visible:ring-2 focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-7"
              >
                <span className="min-w-0 truncate">{opt.label}</span>
                <span aria-hidden="true" className="shrink-0 text-slate-500">
                  ×
                </span>
              </button>
            ))}
            {overflowCount > 0 && (
              <span className="badge-slate text-xs">
                {copy.moreSelected(overflowCount)}
              </span>
            )}
          </div>
        )}

        <ScrollCueContainer
          showTopFade={!hasGroups}
          fadeSize="sm"
          railEndClassName="end-0.5"
          syncKey={visibleOptions.length}
          viewportProps={{
            role: "region",
            "aria-label": label,
            tabIndex: 0,
          }}
          scrollClassName="focus-visible:ring-accent-500 max-h-60 divide-y divide-slate-100 scroll-pt-8 scroll-pb-7 focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-hidden forced-colors:focus-visible:-outline-offset-2"
        >
          {visibleOptions.length === 0 ? (
            <p
              role="status"
              className="px-3 py-4 text-center text-sm text-slate-500"
            >
              {copy.noMatches}
            </p>
          ) : (
            <div ref={listRef} className="divide-y divide-slate-100">
              {groupedVisibleOptions.map((section, sectionIndex) => {
                const headingId = section.group
                  ? `${baseId}-group-${sectionIndex}`
                  : undefined;
                return (
                  <div
                    key={
                      section.group
                        ? `${section.group}-${sectionIndex}`
                        : `ungrouped-${sectionIndex}`
                    }
                    role={section.group ? "group" : undefined}
                    aria-labelledby={headingId}
                    className="divide-y divide-slate-100"
                  >
                    {section.group && (
                      <div
                        id={headingId}
                        className="sticky top-0 z-10 border-b border-slate-100 bg-slate-50/95 px-3 py-1.5 text-[11px] font-semibold tracking-wider text-slate-600 uppercase backdrop-blur-xs"
                      >
                        {section.group}
                      </div>
                    )}
                    {section.items.map((opt) => (
                      <CheckboxListboxRow
                        key={opt.value}
                        option={opt}
                        checked={selectedSet.has(opt.value)}
                        disabled={disabled}
                        invalid={invalid}
                        onToggle={toggle}
                      />
                    ))}
                  </div>
                );
              })}
            </div>
          )}
        </ScrollCueContainer>
      </div>
    </fieldset>
  );
}
