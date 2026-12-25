"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import * as nextIntl from "next-intl";
import { getStickyHeaderHeight } from "../page-contents-nav";

export type FormPositionSection = {
  id: string;
  label: string;
};

type FormPositionLabels = {
  navLabel: string;
  issuesInSection: (count: number) => string;
};

const DEFAULT_LABELS: FormPositionLabels = {
  navLabel: "Form Sections",
  issuesInSection: (count) =>
    count === 1 ? "1 item needs attention" : `${count} items need attention`,
};

const LOCALIZED_DEFAULTS: Record<string, FormPositionLabels> = {
  en: DEFAULT_LABELS,
  zh: {
    navLabel: "表单分区",
    issuesInSection: (count) => `${count} 项待完善`,
  },
  es: {
    navLabel: "Secciones del formulario",
    issuesInSection: (count) =>
      count === 1 ? "1 campo por revisar" : `${count} campos por revisar`,
  },
  fr: {
    navLabel: "Sections du formulaire",
    issuesInSection: (count) =>
      count === 1 ? "1 champ à vérifier" : `${count} champs à vérifier`,
  },
  de: {
    navLabel: "Formularabschnitte",
    issuesInSection: (count) =>
      count === 1 ? "1 Feld prüfen" : `${count} Felder prüfen`,
  },
  ja: {
    navLabel: "フォームのセクション",
    issuesInSection: (count) => `${count}件の要確認項目`,
  },
  ko: {
    navLabel: "양식 섹션",
    issuesInSection: (count) => `확인 필요 ${count}건`,
  },
  el: {
    navLabel: "Ενότητες φόρμας",
    issuesInSection: (count) =>
      count === 1
        ? "1 πεδίο χρειάζεται έλεγχο"
        : `${count} πεδία χρειάζονται έλεγχο`,
  },
};

const readLocale: () => string = (() => {
  try {
    return typeof nextIntl.useLocale === "function"
      ? nextIntl.useLocale
      : () => "en";
  } catch {
    return () => "en";
  }
})();

type FormPositionTranslator = {
  (key: string, values?: Record<string, string | number>): string;
  has?: (key: string) => boolean;
};

const readTranslator: () => FormPositionTranslator | null = (() => {
  try {
    return typeof nextIntl.useTranslations === "function"
      ? () => nextIntl.useTranslations("formPosition")
      : () => null;
  } catch {
    return () => null;
  }
})();

function useFormPositionLabels(labelOverride?: string): FormPositionLabels {
  let locale = "en";
  try {
    locale = readLocale();
  } catch {
    locale = "en";
  }
  const base = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "en";
  const fallback = LOCALIZED_DEFAULTS[base] ?? DEFAULT_LABELS;

  let t: FormPositionTranslator | null = null;
  try {
    t = readTranslator();
  } catch {
    t = null;
  }

  const pick = (
    key: string,
    fallbackText: string,
    values?: Record<string, string | number>,
  ): string => {
    if (!t) return fallbackText;
    try {
      if (typeof t.has === "function" && !t.has(key)) return fallbackText;
      const value = t(key, values);
      return value && value !== key && value !== `formPosition.${key}`
        ? value
        : fallbackText;
    } catch {
      return fallbackText;
    }
  };

  return {
    navLabel: labelOverride ?? pick("navLabel", fallback.navLabel),
    issuesInSection: (count) =>
      pick("issuesInSection", fallback.issuesInSection(count), { count }),
  };
}

const INVALID_SELECTOR = '[aria-invalid="true"], [data-invalid="true"]';
const FOCUSABLE_SELECTOR = [
  "input:not(:disabled):not([type='hidden'])",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "button:not(:disabled)",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

const SECTION_TOP_GAP = 24;
const ACTIVE_THRESHOLD_GAP = 48;
const MANUAL_SCROLL_DRIFT_PX = 8;

/** Returns distinct top-level visible, interactive invalid elements within a section so
 * a group wrapper (`data-invalid="true"`) containing an invalid input counts once instead
 * of twice, and hidden/disabled preview fields never inflate counts or hijack focus. */
function getTopLevelInvalidTargets(root: HTMLElement): HTMLElement[] {
  const matched = Array.from(
    root.querySelectorAll<HTMLElement>(INVALID_SELECTOR),
  );
  return matched.filter((el) => {
    if (
      el.closest("[hidden], [inert], fieldset:disabled") ||
      el.matches(":disabled")
    ) {
      return false;
    }
    const ancestor = el.parentElement?.closest(INVALID_SELECTOR);
    if (ancestor && root.contains(ancestor)) return false;
    return true;
  });
}

function getScrollPane(anchor: HTMLElement | null): HTMLElement | null {
  if (!anchor || typeof window === "undefined") return null;
  const desktop =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 1024px)").matches
      : window.innerWidth >= 1024;
  if (!desktop) return null;
  return anchor.closest<HTMLElement>("#admin-content");
}

function scrollTargetBelowHeader(
  target: HTMLElement,
  anchor: HTMLElement | null,
  focusControl: boolean,
) {
  const pane = getScrollPane(anchor);
  const headerHeight = pane ? 0 : getStickyHeaderHeight();
  const clearance = headerHeight + SECTION_TOP_GAP;

  // Instant scroll matches PageContentsNav so programmatic focus lands after the
  // viewport reaches its destination without fighting WorkspaceHeaderFrame's reveal.
  if (pane) {
    const paneRect = pane.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const destination = Math.max(
      0,
      Math.round(targetRect.top - paneRect.top + pane.scrollTop - clearance),
    );
    pane.scrollTo({ top: destination, behavior: "instant" });
  } else {
    const destination = Math.max(
      0,
      Math.round(
        target.getBoundingClientRect().top + window.scrollY - clearance,
      ),
    );
    window.scrollTo({ top: destination, behavior: "instant" });
  }

  if (focusControl) {
    const focusable = target.matches(FOCUSABLE_SELECTOR)
      ? target
      : target.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
    if (focusable) {
      focusable.focus({ preventScroll: true });
      return;
    }
  }
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

/**
 * Quiet vertical-position wayfinder for long multi-section forms.
 *
 * Keeps the top floating area completely clear for `StatusToast` notifications:
 *   1. On wide screens (`xl+`), sits silently in the empty outer margin beside the
 *      centered form card (`placement="margin"`) using the same borderless editorial
 *      line grammar as `PageContentsNav` — plain 13px section labels along a 1px rail,
 *      with a 2px accent active tick and a quiet 6px crimson dot when a section needs
 *      attention (zero pill boxes or floating top bars).
 *   2. On non-sticky public forms (where `WorkspaceHeaderFrame` is absent), renders a
 *      whisper-thin 2px fixed viewport-top accent hairline that reveals only on scroll.
 */
export function FormPositionBar({
  sections,
  formRef,
  label,
  placement = "margin",
  marginOffsetClass = "me-7",
  className = "",
}: {
  sections: readonly FormPositionSection[];
  formRef?: RefObject<HTMLElement | null>;
  label?: string;
  /** `"margin"` docks cleanly in the outer `xl+` margin beside a `relative` form;
   *  `"inline"` renders in-flow for gallery previews and side-by-side containers. */
  placement?: "margin" | "inline";
  /** Trailing gap between the outer margin rail and the form edge (e.g. `me-7` or `me-14`). */
  marginOffsetClass?: string;
  className?: string;
}) {
  const copy = useFormPositionLabels(label);
  const navRef = useRef<HTMLElement>(null);
  const hairlineTrackRef = useRef<HTMLDivElement>(null);
  const hairlineBarRef = useRef<HTMLDivElement>(null);

  const [activeId, setActiveId] = useState<string | null>(
    () => sections[0]?.id ?? null,
  );
  const [stickyTop, setStickyTop] = useState(32);
  const [invalidCounts, setInvalidCounts] = useState<Record<string, number>>(
    {},
  );

  const manualLock = useRef(false);
  const lockedScrollPos = useRef<number | null>(null);
  const sectionsRef = useRef(sections);
  useLayoutEffect(() => {
    sectionsRef.current = sections;
  });

  const sectionIdsKey = useMemo(
    () => sections.map((section) => section.id).join("|"),
    [sections],
  );
  const sectionCount = sections.length;

  const resolvedActiveId =
    activeId && sections.some((section) => section.id === activeId)
      ? activeId
      : (sections[0]?.id ?? null);

  useEffect(() => {
    if (sectionCount < 2) return;
    let frame: number | null = null;

    const getScrollPosition = (pane: HTMLElement | null) =>
      pane ? pane.scrollTop : window.scrollY;

    const syncAll = () => {
      frame = null;
      const nav = navRef.current;
      const pane = getScrollPane(nav);
      const headerHeight = pane ? 0 : getStickyHeaderHeight();
      const nextStickyTop = headerHeight > 0 ? Math.round(headerHeight) + 24 : 32;
      setStickyTop((prev) => (prev === nextStickyTop ? prev : nextStickyTop));

      // On non-sticky public forms (no WorkspaceHeaderFrame), drive the subtle 2px
      // top-edge scroll hairline directly via DOM refs (zero React re-renders).
      const track = hairlineTrackRef.current;
      const bar = hairlineBarRef.current;
      if (track && bar) {
        if (headerHeight > 0 || pane) {
          // WorkspaceHeaderFrame already provides the 2px scroll hairline.
          track.style.opacity = "0";
          bar.style.transform = "scaleX(0)";
        } else {
          const docEl = document.scrollingElement ?? document.documentElement;
          const scrollTop = Math.max(0, docEl.scrollTop || window.scrollY || 0);
          const maxScroll = Math.max(0, docEl.scrollHeight - window.innerHeight);
          if (maxScroll <= 16 || scrollTop <= 4) {
            track.style.opacity = "0";
            bar.style.transform = "scaleX(0)";
          } else {
            const ratio = Math.min(1, Math.max(0, scrollTop / maxScroll));
            track.style.opacity = "1";
            bar.style.transform = `scaleX(${ratio.toFixed(4)})`;
          }
        }
      }

      const existing = sectionsRef.current
        .map((section) => ({
          section,
          element: document.getElementById(section.id),
        }))
        .filter(
          (
            entry,
          ): entry is { section: FormPositionSection; element: HTMLElement } =>
            entry.element !== null,
        );

      const nextCounts: Record<string, number> = {};
      for (const { section, element } of existing) {
        const invalids = getTopLevelInvalidTargets(element);
        if (invalids.length > 0) {
          nextCounts[section.id] = invalids.length;
        }
      }

      setInvalidCounts((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(nextCounts);
        if (
          prevKeys.length === nextKeys.length &&
          nextKeys.every((key) => prev[key] === nextCounts[key])
        ) {
          return prev;
        }
        return nextCounts;
      });

      if (!existing.length) return;

      const currentScroll = getScrollPosition(pane);
      if (manualLock.current) {
        if (
          lockedScrollPos.current === null ||
          Math.abs(currentScroll - lockedScrollPos.current) <=
            MANUAL_SCROLL_DRIFT_PX
        ) {
          return;
        }
        manualLock.current = false;
        lockedScrollPos.current = null;
      }

      const atBottom = pane
        ? pane.scrollHeight > pane.clientHeight &&
          pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 4
        : document.documentElement.scrollHeight > window.innerHeight &&
          window.scrollY + window.innerHeight >=
            document.documentElement.scrollHeight - 4;

      if (atBottom) {
        setActiveId(existing[existing.length - 1]!.section.id);
        return;
      }

      const viewportTop = pane ? pane.getBoundingClientRect().top : 0;
      const threshold = viewportTop + headerHeight + ACTIVE_THRESHOLD_GAP;
      let current = existing[0]!.section.id;
      for (const { section, element } of existing) {
        if (element.getBoundingClientRect().top <= threshold) {
          current = section.id;
        } else {
          break;
        }
      }
      setActiveId(current);
    };

    const scheduleSync = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(syncAll);
    };

    const releaseLock = () => {
      manualLock.current = false;
      lockedScrollPos.current = null;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        [
          "ArrowDown",
          "ArrowUp",
          "PageDown",
          "PageUp",
          "Home",
          "End",
          " ",
        ].includes(event.key)
      ) {
        releaseLock();
      }
    };

    syncAll();

    const onPaneScroll = (event: Event) => {
      const adminPane = navRef.current?.closest("#admin-content");
      if (adminPane && event.target === adminPane) {
        scheduleSync();
      }
    };
    window.addEventListener("scroll", scheduleSync, { passive: true });
    document.addEventListener("scroll", onPaneScroll, {
      passive: true,
      capture: true,
    });
    window.addEventListener("resize", scheduleSync, { passive: true });
    window.addEventListener("wheel", releaseLock, { passive: true });
    window.addEventListener("touchmove", releaseLock, { passive: true });
    window.addEventListener("keydown", onKeyDown);

    const formEl = formRef?.current ?? navRef.current?.closest("form") ?? null;
    const observeRoot = formEl ?? document.body;
    const mutationObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((records) => {
            const nav = navRef.current;
            const externalChange = records.some(
              (record) => !nav?.contains(record.target),
            );
            if (externalChange) scheduleSync();
          });
    mutationObserver?.observe(observeRoot, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "aria-invalid",
        "data-invalid",
        "hidden",
        "disabled",
        "inert",
      ],
    });

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(scheduleSync);
    if (formEl) resizeObserver?.observe(formEl);
    for (const header of document.querySelectorAll<HTMLElement>(
      "[data-sticky-header]",
    )) {
      resizeObserver?.observe(header);
    }

    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", scheduleSync);
      document.removeEventListener("scroll", onPaneScroll, { capture: true });
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("wheel", releaseLock);
      window.removeEventListener("touchmove", releaseLock);
      window.removeEventListener("keydown", onKeyDown);
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
    };
  }, [sectionCount, sectionIdsKey, formRef]);

  const handleSelectSection = useCallback((id: string) => {
    const nav = navRef.current;
    const targetSection = document.getElementById(id);
    if (!targetSection) return;

    manualLock.current = true;
    setActiveId(id);

    const invalids = getTopLevelInvalidTargets(targetSection);
    if (invalids.length > 0) {
      scrollTargetBelowHeader(invalids[0]!, nav, true);
    } else {
      scrollTargetBelowHeader(targetSection, nav, false);
    }
    const pane = getScrollPane(nav);
    lockedScrollPos.current = pane ? pane.scrollTop : window.scrollY;
  }, []);

  if (sections.length < 2) return null;

  const navList = (
    <nav
      ref={navRef}
      aria-label={copy.navLabel}
      data-form-position-bar=""
      style={placement === "margin" ? { top: `${stickyTop}px` } : undefined}
      className={
        placement === "margin"
          ? `pointer-events-auto sticky ${className}`.trim()
          : className
      }
    >
      <p className="eyebrow mb-2.5">{copy.navLabel}</p>
      <ol className="border-s border-slate-200">
        {sections.map((section) => {
          const active = resolvedActiveId === section.id;
          const errorCount = invalidCounts[section.id] ?? 0;
          const hasErrors = errorCount > 0;
          return (
            <li key={section.id}>
              <button
                type="button"
                data-form-waypoint={section.id}
                data-invalid-count={errorCount}
                aria-current={active ? "location" : undefined}
                aria-label={
                  hasErrors
                    ? `${section.label} (${copy.issuesInSection(errorCount)})`
                    : undefined
                }
                onClick={() => handleSelectSection(section.id)}
                className={`focus-visible:ring-accent-500 -ms-px flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 border-s-2 py-1.5 ps-3 pe-1 text-start text-[13px] leading-5 transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:outline-hidden ${
                  active
                    ? hasErrors
                      ? "border-red-600 font-semibold text-red-700 forced-colors:border-[Highlight]"
                      : "border-[color:var(--action-background)] font-semibold text-slate-900 forced-colors:border-[Highlight]"
                    : hasErrors
                      ? "border-transparent font-medium text-red-700 hover:border-red-300 hover:text-red-800"
                      : "border-transparent font-normal text-slate-600 hover:border-slate-400 hover:text-slate-900"
                }`}
              >
                <span className="min-w-0 leading-snug break-words">
                  {section.label}
                </span>
                {hasErrors ? (
                  <span
                    aria-hidden="true"
                    data-form-waypoint-error-dot=""
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-600 forced-colors:bg-[Highlight]"
                  />
                ) : null}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );

  if (placement === "inline") {
    return navList;
  }

  return (
    <>
      {/* Subtle 2px top-edge scroll hairline for non-sticky public forms only
          (stays hidden whenever WorkspaceHeaderFrame already supplies its own hairline). */}
      <div
        ref={hairlineTrackRef}
        aria-hidden="true"
        data-form-progress-track=""
        style={{ opacity: 0 }}
        className="no-print pointer-events-none fixed inset-x-0 top-0 z-20 h-[2px] overflow-hidden transition-opacity duration-200 ease-out"
      >
        <div
          ref={hairlineBarRef}
          data-form-progress-bar=""
          className="h-full w-full origin-left bg-[color:var(--action-background)] will-change-transform forced-colors:bg-[Highlight] rtl:origin-right"
          style={{ transform: "scaleX(0)" }}
        />
      </div>

      {/* Quiet editorial margin rail on wide desktop (`xl+`): sits outside the centered
          form card with zero visual boxes and leaves the top floating zone untouched. */}
      <div
        className={`no-print pointer-events-none absolute inset-y-0 end-full ${marginOffsetClass} my-0 hidden w-44 xl:block`}
      >
        {navList}
      </div>
    </>
  );
}
