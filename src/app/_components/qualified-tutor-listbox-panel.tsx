"use client";

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useTranslations } from "next-intl";
import { useIdentityChecking } from "./identity-curtain";
import {
  notifyPopoverOpened,
  onPopoverFocusExit,
  onSiblingPopoverOpen,
  shouldIgnorePopoverEscape,
} from "./popover-escape";
import type { QualificationOption } from "~/lib/assignment-qualification";
import {
  formatTutorWorkloadCompact,
  type ClassifiedAssignmentTutor,
} from "~/lib/tutor-assignment-options";
import { matchesPersonSearch, normalizeSearchText } from "~/lib/person-search";

type PanelCoords = {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
};

type MetadataSegment = {
  key: string;
  text: string;
  tone: "default" | "positive" | "warning";
};

type TutorWithNestedUser = QualificationOption & {
  user?: { username?: string | null } | null;
};

const VIEWPORT_GUTTER = 12;
const MENU_OFFSET = 6;
const MIN_PANEL_WIDTH = 320;
const MAX_PANEL_HEIGHT = 420;
const MIN_COMFORTABLE_BELOW = 240;
const SEARCH_THRESHOLD = 8;
const TYPEAHEAD_RESET_MS = 500;

export function isIgnoredNavKeyEvent(
  event: KeyboardEvent | ReactKeyboardEvent,
): boolean {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  const composing =
    Boolean((event as { isComposing?: boolean }).isComposing) ||
    Boolean(native?.isComposing);
  return (
    event.defaultPrevented ||
    composing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey
  );
}

function CheckMark() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      className="text-accent-700 h-3.5 w-3.5 shrink-0"
    >
      <path
        d="M3.5 8.25 6.5 11.25 12.5 4.75"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function initialTutorId(
  all: readonly ClassifiedAssignmentTutor[],
  initialFocus: "selected" | "first" | "last",
  value: string,
): string | null {
  if (!all.length) return null;
  if (initialFocus === "last") return all[all.length - 1]!.tutor.id;
  if (initialFocus === "selected" && value) {
    const match = all.find((entry) => entry.tutor.id === value);
    if (match) return match.tutor.id;
  }
  return all[0]!.tutor.id;
}

export function QualifiedTutorListboxPanel({
  listboxId,
  label,
  value,
  totalTutorCount,
  available,
  unavailable,
  optionName,
  retainedTutor,
  showingRetained,
  retainedWorkloadSuffix,
  availabilityConfidence,
  hasMatchingContext,
  matchingLoading,
  matchingError,
  initialFocus,
  focusRequestSeq,
  triggerRef,
  labelRef,
  portalTarget,
  onSelect,
  onClose,
}: {
  listboxId: string;
  label: string;
  value: string;
  totalTutorCount: number;
  available: readonly ClassifiedAssignmentTutor[];
  unavailable: readonly ClassifiedAssignmentTutor[];
  optionName: (tutor: QualificationOption) => string;
  retainedTutor?: QualificationOption;
  showingRetained: boolean;
  retainedWorkloadSuffix: string;
  availabilityConfidence: "verified" | "checking" | "unverified";
  hasMatchingContext: boolean;
  matchingLoading: boolean;
  matchingError: boolean;
  initialFocus: "selected" | "first" | "last";
  focusRequestSeq: number;
  triggerRef: RefObject<HTMLButtonElement | null>;
  labelRef: RefObject<HTMLLabelElement | null>;
  portalTarget: HTMLElement;
  onSelect: (tutorId: string) => void;
  onClose: (restoreFocus: boolean, preventScroll?: boolean) => void;
}) {
  const t = useTranslations("assignmentQualification");
  const checkingIdentity = useIdentityChecking();
  const availableHeadingId = useId();
  const unavailableHeadingId = useId();

  const panelRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const clearRef = useRef<HTMLButtonElement>(null);
  const initialFocusedRef = useRef(false);
  const typeaheadRef = useRef<{ buffer: string; timer: number | null }>({
    buffer: "",
    timer: null,
  });

  const [search, setSearch] = useState("");
  const [activeTutorId, setActiveTutorId] = useState<string | null>(() =>
    initialTutorId([...available, ...unavailable], initialFocus, value),
  );
  const [coords, setCoords] = useState<PanelCoords | null>(null);

  const showSearch = totalTutorCount >= SEARCH_THRESHOLD;
  const prevShowSearchRef = useRef(showSearch);
  const trimmedSearch = showSearch ? search.trim() : "";

  const matchesQueryText = useCallback(
    (entry: ClassifiedAssignmentTutor, query: string) => {
      if (!query) return true;
      const nestedUsername = (entry.tutor as TutorWithNestedUser).user?.username;
      return matchesPersonSearch(
        { englishName: entry.tutor.englishName },
        query,
        [entry.tutor.username, nestedUsername, optionName(entry.tutor)],
      );
    },
    [optionName],
  );

  const filteredAvailable = useMemo(
    () => available.filter((entry) => matchesQueryText(entry, trimmedSearch)),
    [available, matchesQueryText, trimmedSearch],
  );
  const filteredUnavailable = useMemo(
    () => unavailable.filter((entry) => matchesQueryText(entry, trimmedSearch)),
    [unavailable, matchesQueryText, trimmedSearch],
  );
  const flatVisibleOptions = useMemo(
    () => [...filteredAvailable, ...filteredUnavailable],
    [filteredAvailable, filteredUnavailable],
  );
  const firstUnwillingInAvailableIndex = useMemo(() => {
    const idx = filteredAvailable.findIndex((entry) => entry.willing === false);
    return idx > 0 ? idx : -1;
  }, [filteredAvailable]);

  // Track active option by tutor ID so async workload/matching refetches never
  // shift Enter onto a different tutor when rows re-sort across groups.
  const effectiveActiveIndex = useMemo(() => {
    if (flatVisibleOptions.length === 0) return -1;
    if (activeTutorId) {
      const matchIdx = flatVisibleOptions.findIndex(
        (entry) => entry.tutor.id === activeTutorId,
      );
      if (matchIdx >= 0) return matchIdx;
    }
    return 0;
  }, [flatVisibleOptions, activeTutorId]);

  const activeEntry =
    effectiveActiveIndex >= 0
      ? flatVisibleOptions[effectiveActiveIndex]
      : undefined;
  const activeOptionId = activeEntry
    ? `${listboxId}-opt-${activeEntry.tutor.id}`
    : undefined;

  const focusPanelControl = useCallback(() => {
    if (showSearch && searchRef.current) {
      searchRef.current.focus({ preventScroll: true });
    } else {
      listboxRef.current?.focus({ preventScroll: true });
    }
  }, [showSearch]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    if (trigger.disabled || trigger.closest("fieldset:disabled")) {
      onClose(false);
      return;
    }
    const triggerRect = trigger.getBoundingClientRect();
    const vv = window.visualViewport;
    const viewportLeft = vv?.offsetLeft ?? 0;
    const viewportTop = vv?.offsetTop ?? 0;
    const viewportWidth = vv?.width ?? window.innerWidth;
    const viewportHeight = vv?.height ?? window.innerHeight;
    const viewportRight = viewportLeft + viewportWidth;
    const viewportBottom = viewportTop + viewportHeight;

    // Only dismiss when the trigger actually scrolls out of the layout viewport.
    // A mobile software keyboard shrinking `visualViewport` over a lower-screen
    // trigger must keep the focused picker open and clamped inside the visible area.
    if (
      triggerRect.width > 0 &&
      triggerRect.height > 0 &&
      (triggerRect.bottom < 0 || triggerRect.top > window.innerHeight)
    ) {
      onClose(false);
      return;
    }

    const width = Math.min(
      Math.max(200, viewportWidth - VIEWPORT_GUTTER * 2),
      Math.max(triggerRect.width, MIN_PANEL_WIDTH),
    );
    let left = triggerRect.left;
    if (left + width > viewportRight - VIEWPORT_GUTTER) {
      left = viewportRight - VIEWPORT_GUTTER - width;
    }
    if (left < viewportLeft + VIEWPORT_GUTTER) {
      left = viewportLeft + VIEWPORT_GUTTER;
    }

    // Measure natural content height (chrome + listbox scrollHeight) rather than
    // clamped panel.scrollHeight so upward/downward flips stay accurate across resizes.
    const chromeHeight =
      (headerRef.current?.offsetHeight ?? 0) +
      (noticeRef.current?.offsetHeight ?? 0);
    const listNaturalHeight = listboxRef.current?.scrollHeight ?? 0;
    const measuredHeight =
      listNaturalHeight > 0
        ? Math.min(chromeHeight + listNaturalHeight + 2, MAX_PANEL_HEIGHT)
        : 300;

    const availableVisualHeight = Math.max(
      120,
      Math.floor(viewportHeight - VIEWPORT_GUTTER * 2),
    );
    const spaceBelow =
      viewportBottom - triggerRect.bottom - MENU_OFFSET - VIEWPORT_GUTTER;
    const spaceAbove =
      triggerRect.top - viewportTop - MENU_OFFSET - VIEWPORT_GUTTER;
    // Prefer opening downward whenever there is comfortable vertical room (>=240px)
    // so the field's label and the student's availability timetable above stay visible.
    const openUpward =
      spaceBelow < Math.min(measuredHeight, MIN_COMFORTABLE_BELOW) &&
      spaceAbove > spaceBelow;
    const directionalSpace = openUpward ? spaceAbove : spaceBelow;
    const maxHeight = Math.min(
      MAX_PANEL_HEIGHT,
      availableVisualHeight,
      Math.max(140, Math.floor(directionalSpace)),
    );
    const renderedHeight = Math.min(measuredHeight, maxHeight);
    const minTop = viewportTop + VIEWPORT_GUTTER;
    const maxTop = Math.max(
      minTop,
      viewportBottom - VIEWPORT_GUTTER - renderedHeight,
    );
    const rawTop = openUpward
      ? triggerRect.top - MENU_OFFSET - renderedHeight
      : triggerRect.bottom + MENU_OFFSET;
    const top = Math.min(maxTop, Math.max(minTop, rawTop));
    const clampedMaxHeight = Math.max(
      120,
      Math.min(maxHeight, Math.floor(viewportBottom - VIEWPORT_GUTTER - top)),
    );

    setCoords({ top, left, width, maxHeight: clampedMaxHeight });
  }, [triggerRef, onClose]);

  useLayoutEffect(() => {
    updatePosition();
  }, [
    filteredAvailable.length,
    filteredUnavailable.length,
    showSearch,
    hasMatchingContext,
    matchingLoading,
    matchingError,
    updatePosition,
  ]);

  // Focus only once coords are laid out (and never while visibility is hidden)
  // so real browsers honor .focus() reliably on open. Also transfer focus cleanly
  // if the roster size crosses the search threshold while the menu is open.
  const positioned = coords !== null;
  useLayoutEffect(() => {
    if (!positioned) return;
    if (!initialFocusedRef.current) {
      initialFocusedRef.current = true;
      prevShowSearchRef.current = showSearch;
      focusPanelControl();
      return;
    }
    if (prevShowSearchRef.current !== showSearch) {
      prevShowSearchRef.current = showSearch;
      focusPanelControl();
    }
  }, [positioned, showSearch, focusPanelControl]);

  // Re-focus the panel if the user presses ArrowDown/ArrowUp on the trigger while open.
  useEffect(() => {
    if (focusRequestSeq === 0) return;
    focusPanelControl();
  }, [focusRequestSeq, focusPanelControl]);

  // Coordinate with sibling popovers and confirmed focus exits in the same layer.
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    notifyPopoverOpened(panel);
    const stopSibling = onSiblingPopoverOpen(panel, () => onClose(false));
    const stopFocusExit = onPopoverFocusExit(panel, () => {
      const active = document.activeElement;
      if (active && triggerRef.current?.contains(active)) return;
      onClose(false);
    });
    return () => {
      stopSibling();
      stopFocusExit();
    };
  }, [onClose, triggerRef]);

  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const keepFocusOnHeaderWhitespace = (event: MouseEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.tagName !== "INPUT" &&
        target.tagName !== "BUTTON"
      ) {
        event.preventDefault();
      }
    };
    header.addEventListener("mousedown", keepFocusOnHeaderWhitespace);
    return () =>
      header.removeEventListener("mousedown", keepFocusOnHeaderWhitespace);
  }, []);

  useEffect(() => {
    const currentTypeahead = typeaheadRef.current;
    return () => {
      if (currentTypeahead.timer !== null) {
        window.clearTimeout(currentTypeahead.timer);
      }
    };
  }, []);

  // Scroll the active row into view only after the panel has its real on-screen
  // dimensions, and re-scroll whenever activeOptionId or its position changes.
  useEffect(() => {
    if (!positioned || !activeOptionId) return;
    const node = document.getElementById(activeOptionId);
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [positioned, activeOptionId, effectiveActiveIndex]);

  useEffect(() => {
    const onOutsidePointer = (event: PointerEvent) => {
      if (checkingIdentity) return;
      const target = event.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        labelRef.current?.contains(target) ||
        panelRef.current?.contains(target)
      ) {
        return;
      }
      onClose(false);
    };

    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (checkingIdentity || isIgnoredNavKeyEvent(event)) return;
      if (event.key !== "Escape") return;
      if (shouldIgnorePopoverEscape(panelRef.current, event)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose(true, true);
    };

    const onViewportScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && panelRef.current?.contains(target)) return;
      updatePosition();
    };

    const onResize = () => updatePosition();

    document.addEventListener("pointerdown", onOutsidePointer);
    document.addEventListener("keydown", onDocumentKeyDown);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onViewportScroll, true);
    window.visualViewport?.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("scroll", onResize);
    return () => {
      document.removeEventListener("pointerdown", onOutsidePointer);
      document.removeEventListener("keydown", onDocumentKeyDown);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onViewportScroll, true);
      window.visualViewport?.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("scroll", onResize);
    };
  }, [checkingIdentity, triggerRef, labelRef, onClose, updatePosition]);

  const moveActive = (delta: number) => {
    if (!flatVisibleOptions.length) return;
    const base = effectiveActiveIndex >= 0 ? effectiveActiveIndex : 0;
    const nextIdx =
      (base + delta + flatVisibleOptions.length) % flatVisibleOptions.length;
    setActiveTutorId(flatVisibleOptions[nextIdx]!.tutor.id);
  };

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (checkingIdentity || isIgnoredNavKeyEvent(event)) return;
    const inSearchInput = document.activeElement === searchRef.current;
    const inClearButton = document.activeElement === clearRef.current;

    if (event.key === "Escape") {
      if (shouldIgnorePopoverEscape(panelRef.current, event.nativeEvent)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose(true, true);
      return;
    }

    if (event.key === "Tab") {
      if (inSearchInput && !event.shiftKey && clearRef.current) {
        event.preventDefault();
        clearRef.current.focus();
        return;
      }
      if (inClearButton && event.shiftKey) {
        event.preventDefault();
        focusPanelControl();
        return;
      }
      if (
        !inSearchInput &&
        !inClearButton &&
        !event.shiftKey &&
        clearRef.current
      ) {
        event.preventDefault();
        clearRef.current.focus();
        return;
      }
      // Restore focus synchronously to the trigger before closing so native
      // Tab / Shift+Tab advances from the trigger's real DOM position.
      onClose(true, true);
      return;
    }

    if (inClearButton) return;
    if (!flatVisibleOptions.length) return;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === "Home" && !inSearchInput) {
      event.preventDefault();
      setActiveTutorId(flatVisibleOptions[0]!.tutor.id);
    } else if (event.key === "End" && !inSearchInput) {
      event.preventDefault();
      setActiveTutorId(
        flatVisibleOptions[flatVisibleOptions.length - 1]!.tutor.id,
      );
    } else if (event.key === "Enter" || (event.key === " " && !inSearchInput)) {
      if (activeEntry) {
        event.preventDefault();
        onSelect(activeEntry.tutor.id);
      }
    } else if (
      !inSearchInput &&
      event.key.length === 1 &&
      event.key.trim().length > 0
    ) {
      // Single-key typeahead for compact (< 8 tutor) lists without a search box.
      const nextBuffer = normalizeSearchText(
        typeaheadRef.current.buffer + event.key,
      );
      if (typeaheadRef.current.timer !== null) {
        window.clearTimeout(typeaheadRef.current.timer);
      }
      typeaheadRef.current.buffer = nextBuffer;
      typeaheadRef.current.timer = window.setTimeout(() => {
        typeaheadRef.current.buffer = "";
        typeaheadRef.current.timer = null;
      }, TYPEAHEAD_RESET_MS);
      const start = (effectiveActiveIndex + 1) % flatVisibleOptions.length;
      for (let offset = 0; offset < flatVisibleOptions.length; offset += 1) {
        const candidate =
          flatVisibleOptions[(start + offset) % flatVisibleOptions.length]!;
        if (
          normalizeSearchText(optionName(candidate.tutor)).startsWith(
            nextBuffer,
          )
        ) {
          event.preventDefault();
          setActiveTutorId(candidate.tutor.id);
          break;
        }
      }
    }
  };

  const buildRowMetadata = (
    entry: ClassifiedAssignmentTutor,
  ): MetadataSegment[] => {
    const parts: MetadataSegment[] = [];
    if (entry.group === "available") {
      if (entry.sharedSlotCount !== null) {
        parts.push({
          key: "times",
          text: t("matchingTimes", { count: entry.sharedSlotCount }),
          tone: "default",
        });
      }
      if (entry.matchingKnown) {
        if (entry.willing === true) {
          parts.push({ key: "willing", text: t("willing"), tone: "positive" });
        } else if (entry.willing === false) {
          parts.push({
            key: "unwilling",
            text: t("unwilling"),
            tone: "warning",
          });
        } else {
          parts.push({
            key: "unset",
            text: t("willingnessUnset"),
            tone: "default",
          });
        }
      }
      return parts;
    }

    for (const reason of entry.unavailableReasons) {
      if (reason === "unqualified") {
        parts.push({
          key: "unqualified",
          text: t("unqualified"),
          tone: "default",
        });
      } else if (reason === "overCapacity") {
        parts.push({
          key: "overCapacity",
          text: t("overCapacity"),
          tone: "warning",
        });
      } else if (reason === "atCapacity") {
        parts.push({
          key: "atCapacity",
          text: t("atCapacity"),
          tone: "warning",
        });
      } else if (reason === "noSharedTimes") {
        parts.push({
          key: "noSharedTimes",
          text: t("noMatchingTimes"),
          tone: "default",
        });
      }
    }
    if (entry.qualified && entry.matchingKnown && entry.willing === false) {
      parts.push({ key: "unwilling", text: t("unwilling"), tone: "warning" });
    }
    if (entry.sharedSlotCount !== null && entry.sharedSlotCount > 0) {
      parts.push({
        key: "times",
        text: t("matchingTimes", { count: entry.sharedSlotCount }),
        tone: "default",
      });
    }
    return parts;
  };

  const renderOptionRow = (
    entry: ClassifiedAssignmentTutor,
    flatIndex: number,
    showUnwillingDivider = false,
  ) => {
    const isSelected = value === entry.tutor.id;
    const isActive = flatIndex === effectiveActiveIndex;
    const workloadSuffix = formatTutorWorkloadCompact(
      entry.workloadCount,
      entry.preferredMaximum,
      entry.workloadKnown,
    );
    const metadata = buildRowMetadata(entry);
    const isAvailable = entry.group === "available";

    return (
      <div
        key={entry.tutor.id}
        className={
          showUnwillingDivider
            ? "mt-1 border-t border-slate-100 pt-1"
            : undefined
        }
      >
        <button
          id={`${listboxId}-opt-${entry.tutor.id}`}
          type="button"
          role="option"
          aria-selected={isSelected}
          tabIndex={-1}
          onMouseEnter={() => setActiveTutorId(entry.tutor.id)}
          onClick={() => onSelect(entry.tutor.id)}
          className={`flex min-h-11 w-full cursor-pointer flex-col justify-center rounded-lg px-2.5 py-2 text-start transition-colors lg:min-h-10 ${
            isSelected
              ? isActive
                ? "bg-accent-50 ring-accent-400/70 ring-1 ring-inset forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]"
                : "bg-accent-50/75"
              : isActive
                ? "bg-slate-100 ring-1 ring-slate-300/80 ring-inset forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]"
                : "hover:bg-slate-50"
          }`}
        >
          <span className="flex w-full items-center justify-between gap-3">
            <span
              className={`min-w-0 truncate text-sm leading-5 font-medium ${
                isAvailable ? "text-slate-900" : "text-slate-700"
              }`}
            >
              {optionName(entry.tutor)}
            </span>{" "}
            <span className="flex shrink-0 items-center gap-1.5">
              <span
                className={`text-xs font-medium tabular-nums ${
                  entry.atCapacity ? "text-amber-800" : "text-slate-600"
                }`}
              >
                {workloadSuffix}
              </span>
              {isSelected && <CheckMark />}
            </span>
          </span>
          {metadata.length > 0 && (
            <>
              {" "}
              <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs leading-4">
                {metadata.map((segment, idx) => (
                  <Fragment key={segment.key}>
                    {idx > 0 && (
                      <>
                        {" "}
                        <span aria-hidden="true" className="text-slate-300">
                          ·
                        </span>{" "}
                      </>
                    )}
                    <span
                      className={
                        segment.tone === "positive"
                          ? "font-medium text-emerald-800"
                          : segment.tone === "warning"
                            ? "font-medium text-amber-800"
                            : "text-slate-600"
                      }
                    >
                      {segment.text}
                    </span>
                  </Fragment>
                ))}
              </span>
            </>
          )}
        </button>
      </div>
    );
  };

  const availableHeadingLabel =
    availabilityConfidence === "checking"
      ? t("availableGroupChecking")
      : availabilityConfidence === "unverified"
        ? t("availableGroupUnverified")
        : t("availableGroup");

  return createPortal(
    <div
      ref={panelRef}
      data-identity-checking={checkingIdentity ? "" : undefined}
      inert={checkingIdentity}
      aria-hidden={checkingIdentity || undefined}
      style={
        coords
          ? {
              position: "fixed",
              top: `${coords.top}px`,
              left: `${coords.left}px`,
              width: `${coords.width}px`,
              maxHeight: `${coords.maxHeight}px`,
            }
          : {
              position: "fixed",
              top: "-9999px",
              left: "-9999px",
            }
      }
      className="popover-surface z-30 flex flex-col overflow-hidden"
    >
      {(showSearch || value) && (
        <div
          ref={headerRef}
          className="flex shrink-0 items-center gap-2 border-b border-slate-200/80 bg-white px-2.5 py-2"
        >
          {showSearch ? (
            <input
              ref={searchRef}
              type="search"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={true}
              aria-label={t("searchTutors")}
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              placeholder={t("searchTutorsPlaceholder")}
              value={search}
              onKeyDown={handlePanelKeyDown}
              onChange={(event) => {
                const nextSearch = event.target.value;
                setSearch(nextSearch);
                const nextQuery = nextSearch.trim();
                const firstMatch =
                  available.find((entry) => matchesQueryText(entry, nextQuery)) ??
                  unavailable.find((entry) => matchesQueryText(entry, nextQuery));
                setActiveTutorId(firstMatch?.tutor.id ?? null);
              }}
              className="input control-compact min-w-0 flex-1"
            />
          ) : (
            <span className="min-w-0 flex-1 truncate ps-1 text-xs text-slate-600">
              {label}
            </span>
          )}
          {value && (
            <button
              ref={clearRef}
              type="button"
              onKeyDown={handlePanelKeyDown}
              onClick={() => onSelect("")}
              className="link shrink-0 px-1.5 text-xs"
            >
              {t("clearSelection")}
            </button>
          )}
        </div>
      )}
      {hasMatchingContext && (matchingLoading || matchingError) && (
        <div
          ref={noticeRef}
          role={matchingError ? "status" : undefined}
          className="shrink-0 border-b border-slate-200/70 bg-slate-50/80 px-3 py-1.5 text-xs text-slate-600"
        >
          {matchingError ? t("matchingUnavailable") : t("matchingLoading")}
        </div>
      )}
      <div
        ref={listboxRef}
        id={listboxId}
        role="listbox"
        tabIndex={-1}
        aria-label={label}
        aria-activedescendant={showSearch ? undefined : activeOptionId}
        onKeyDown={handlePanelKeyDown}
        className="min-h-0 flex-1 scroll-pt-9 overflow-y-auto overscroll-contain p-1.5 focus:outline-hidden"
      >
        {showingRetained && retainedTutor && (
          <div className="mb-1 border-b border-slate-100 pb-1">
            <div
              role="option"
              aria-selected="true"
              aria-disabled="true"
              className="flex min-h-10 items-center justify-between gap-3 rounded-lg bg-slate-50 px-2.5 py-2 text-sm text-slate-600"
            >
              <span className="min-w-0 truncate font-medium">
                {optionName(retainedTutor)}
              </span>{" "}
              <span className="shrink-0 text-xs font-medium tabular-nums">
                {retainedWorkloadSuffix}
              </span>
            </div>
          </div>
        )}

        {trimmedSearch && flatVisibleOptions.length === 0 ? (
          <p className="px-2.5 py-4 text-center text-xs text-slate-600">
            {t("noMatchingTutors")}
          </p>
        ) : (
          <>
            {(!trimmedSearch || filteredAvailable.length > 0) && (
              <div role="group" aria-labelledby={availableHeadingId}>
                <div
                  id={availableHeadingId}
                  className="sticky top-0 z-10 -mx-1.5 mb-1 flex items-center justify-between bg-slate-50/95 px-3 py-1.5 text-xs font-semibold text-slate-700 backdrop-blur-xs"
                >
                  <span>{availableHeadingLabel}</span>{" "}
                  <span className="font-medium text-slate-600 tabular-nums">
                    {filteredAvailable.length}
                  </span>
                </div>
                {filteredAvailable.length > 0 ? (
                  <div className="space-y-0.5">
                    {filteredAvailable.map((entry, idx) =>
                      renderOptionRow(
                        entry,
                        idx,
                        idx === firstUnwillingInAvailableIndex,
                      ),
                    )}
                  </div>
                ) : (
                  <p className="px-2.5 py-2 text-xs text-slate-600">
                    {t("noAvailableTutors")}
                  </p>
                )}
              </div>
            )}

            {filteredUnavailable.length > 0 && (
              <div
                role="group"
                aria-labelledby={unavailableHeadingId}
                className={
                  !trimmedSearch || filteredAvailable.length > 0
                    ? "mt-2 border-t border-slate-200 pt-1.5"
                    : undefined
                }
              >
                <div
                  id={unavailableHeadingId}
                  className="sticky top-0 z-10 -mx-1.5 mb-1 flex items-center justify-between bg-slate-50/95 px-3 py-1.5 text-xs font-semibold text-slate-600 backdrop-blur-xs"
                >
                  <span>{t("unavailableGroup")}</span>{" "}
                  <span className="font-medium text-slate-600 tabular-nums">
                    {filteredUnavailable.length}
                  </span>
                </div>
                <div className="space-y-0.5">
                  {filteredUnavailable.map((entry, idx) =>
                    renderOptionRow(entry, filteredAvailable.length + idx),
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>,
    portalTarget,
  );
}
