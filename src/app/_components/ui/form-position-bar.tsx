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
  type RefObject,
} from "react";
import * as nextIntl from "next-intl";
import { getStickyHeaderHeight } from "../page-contents-nav";
import {
  getTopLevelInvalidTargets,
  resolveFocusableInvalidTarget,
} from "./form-validation";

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

const SECTION_TOP_GAP = 24;
const ACTIVE_THRESHOLD_GAP = 48;
const MANUAL_SCROLL_DRIFT_PX = 8;
const MAX_LABEL_GAP_PX = 96;
const MAX_SECTION_HEADING_INCLUDE_PX = 120;

function getScrollPane(anchor: HTMLElement | null): HTMLElement | null {
  if (!anchor || typeof window === "undefined") return null;
  const desktop =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 64rem)").matches
      : window.innerWidth >= 1024;
  if (!desktop) return null;
  const pane = anchor.closest<HTMLElement>("#admin-content");
  if (!pane) return null;
  const overflowY = getComputedStyle(pane).overflowY;
  // Match WorkspaceHeaderFrame: treat `#admin-content` as the scroll owner when
  // its pane scrolling is active (or in jsdom where Tailwind styles are absent).
  if (
    overflowY === "" ||
    overflowY === "visible" ||
    /^(auto|scroll)$/.test(overflowY)
  ) {
    return pane;
  }
  return null;
}

function isVisuallyHiddenLabel(el: HTMLElement): boolean {
  if (el.closest(".sr-only, [hidden], [inert]")) {
    return true;
  }
  const rect = el.getBoundingClientRect();
  return rect.width <= 1 && rect.height <= 1;
}

function getAssociatedLabels(el: HTMLElement): HTMLElement[] {
  const labels: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const add = (candidate: HTMLElement | null | undefined) => {
    if (!candidate || seen.has(candidate) || isVisuallyHiddenLabel(candidate)) {
      return;
    }
    seen.add(candidate);
    labels.push(candidate);
  };

  add(el.closest<HTMLElement>("label"));

  if (
    "labels" in el &&
    el.labels instanceof NodeList &&
    el.labels.length > 0
  ) {
    for (const label of Array.from(el.labels)) {
      if (label instanceof HTMLElement) add(label);
    }
  } else if (
    el.id &&
    typeof CSS !== "undefined" &&
    typeof CSS.escape === "function"
  ) {
    for (const label of document.querySelectorAll<HTMLElement>(
      `label[for="${CSS.escape(el.id)}"]`,
    )) {
      add(label);
    }
  }

  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    for (const refId of labelledBy.trim().split(/\s+/)) {
      if (!refId) continue;
      const refEl = document.getElementById(refId);
      if (refEl) {
        // E.g. SignupEmailField nests `<span id={labelId}>` inside `<button className="label">`.
        add(refEl.closest<HTMLElement>("button, label") ?? refEl);
      }
    }
  }

  return labels;
}

/** Computes the top edge to align below the sticky header when jumping to an
 * invalid field so its associated `<label>` / `aria-labelledby` trigger stays
 * visible, and includes the enclosing section heading when the invalid field is
 * right at the top of that section so the `<legend>` is never sliced in half. */
function getInvalidScrollTop(
  target: HTMLElement,
  focusable: HTMLElement | null,
  section: HTMLElement | null,
  availableViewportHeight: number,
): number {
  const targetRect = target.getBoundingClientRect();
  let top = targetRect.top;
  const candidates = getAssociatedLabels(target);
  if (focusable && focusable !== target) {
    candidates.push(...getAssociatedLabels(focusable));
  }
  for (const label of candidates) {
    const labelRect = label.getBoundingClientRect();
    if (
      labelRect.top < top &&
      targetRect.top - labelRect.bottom <= MAX_LABEL_GAP_PX
    ) {
      top = labelRect.top;
    }
  }
  if (section && section !== target) {
    const sectionRect = section.getBoundingClientRect();
    // For tall `data-invalid` containers (e.g. `AvailabilitySlotPicker`), check
    // viewport fit against the focused control's visible box so the section
    // `<legend>` still stays framed instead of getting sliced at the top edge.
    const fitBottom =
      focusable && focusable !== target
        ? Math.max(
            focusable.getBoundingClientRect().bottom,
            focusable.closest("label")?.getBoundingClientRect().bottom ?? 0,
          )
        : targetRect.bottom;
    if (
      sectionRect.top < top &&
      top - sectionRect.top <= MAX_SECTION_HEADING_INCLUDE_PX &&
      (fitBottom - sectionRect.top <= availableViewportHeight ||
        targetRect.bottom - top > availableViewportHeight)
    ) {
      top = sectionRect.top;
    }
  }
  return top;
}

/** Resolves a reachable focus target for section jumps. Nested `<fieldset>`s inside
 * a disabled outer `<fieldset>` (e.g. `readOnly` signup previews) match `:disabled`
 * and refuse focus in spec-compliant browsers; focusing the direct `<legend>` stays
 * reachable and anchors the `focus-visible` ring cleanly to the section heading. */
function resolveSectionFocusTarget(target: HTMLElement): HTMLElement {
  if (target.tagName === "FIELDSET") {
    const legend = Array.from(target.children).find(
      (child): child is HTMLElement => child.tagName === "LEGEND",
    );
    if (legend && !legend.closest("[hidden], [inert]")) {
      const style = getComputedStyle(legend);
      if (style.display !== "none" && style.visibility !== "hidden") {
        return legend;
      }
    }
  }
  return target;
}

function scrollTargetBelowHeader(
  target: HTMLElement,
  anchor: HTMLElement | null,
  focusControl: boolean,
  section: HTMLElement | null = null,
) {
  const pane = getScrollPane(anchor);
  const headerHeight = pane ? 0 : getStickyHeaderHeight();
  const clearance = headerHeight + SECTION_TOP_GAP;
  const viewportHeight =
    pane && pane.clientHeight > 0 ? pane.clientHeight : window.innerHeight;
  const availableViewportHeight = Math.max(0, viewportHeight - clearance);
  const focusable = focusControl ? resolveFocusableInvalidTarget(target) : null;
  const targetTop = focusControl
    ? getInvalidScrollTop(target, focusable, section, availableViewportHeight)
    : target.getBoundingClientRect().top;

  // Instant scroll matches PageContentsNav so programmatic focus lands after the
  // viewport reaches its destination without fighting WorkspaceHeaderFrame's reveal.
  if (pane) {
    const paneRect = pane.getBoundingClientRect();
    const destination = Math.max(
      0,
      Math.round(targetTop - paneRect.top + pane.scrollTop - clearance),
    );
    pane.scrollTo({ top: destination, behavior: "instant" });
  } else {
    const destination = Math.max(
      0,
      Math.round(targetTop + window.scrollY - clearance),
    );
    window.scrollTo({ top: destination, behavior: "instant" });
  }

  if (focusable) {
    focusable.focus({ preventScroll: true });
    return;
  }
  const focusTarget = resolveSectionFocusTarget(target);
  if (!focusTarget.hasAttribute("tabindex")) focusTarget.tabIndex = -1;
  focusTarget.focus({ preventScroll: true });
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
  const summaryId = useId();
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
    let pendingInvalidScan = false;
    let lastHairlineOpacity: string | null = null;
    let lastHairlineTransform: string | null = null;

    const getScrollPosition = (pane: HTMLElement | null) =>
      pane ? pane.scrollTop : window.scrollY;

    const resolveExistingSections = () =>
      sectionsRef.current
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

    const scanInvalidCounts = (
      existing: readonly {
        section: FormPositionSection;
        element: HTMLElement;
      }[],
    ) => {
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
    };

    const syncScroll = (scanInvalids: boolean) => {
      frame = null;
      const shouldScanInvalids = scanInvalids || pendingInvalidScan;
      pendingInvalidScan = false;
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
        let nextOpacity = "0";
        let nextTransform = "scaleX(0)";
        if (headerHeight <= 0 && !pane) {
          const docEl = document.scrollingElement ?? document.documentElement;
          const scrollTop = Math.max(0, docEl.scrollTop || window.scrollY || 0);
          const maxScroll = Math.max(0, docEl.scrollHeight - window.innerHeight);
          if (maxScroll > 16 && scrollTop > 4) {
            const ratio = Math.min(1, Math.max(0, scrollTop / maxScroll));
            nextOpacity = "1";
            nextTransform = `scaleX(${ratio.toFixed(4)})`;
          }
        }
        if (lastHairlineOpacity !== nextOpacity) {
          track.style.opacity = nextOpacity;
          lastHairlineOpacity = nextOpacity;
        }
        if (lastHairlineTransform !== nextTransform) {
          bar.style.transform = nextTransform;
          lastHairlineTransform = nextTransform;
        }
      }

      const existing = resolveExistingSections();
      if (shouldScanInvalids) {
        scanInvalidCounts(existing);
      }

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

    const scheduleScrollSync = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => syncScroll(false));
    };

    const scheduleFullSync = () => {
      pendingInvalidScan = true;
      if (frame !== null) return;
      frame = requestAnimationFrame(() => syncScroll(true));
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

    syncScroll(true);

    const onPaneScroll = (event: Event) => {
      const adminPane = navRef.current?.closest("#admin-content");
      if (adminPane && event.target === adminPane) {
        scheduleScrollSync();
      }
    };
    window.addEventListener("scroll", scheduleScrollSync, { passive: true });
    document.addEventListener("scroll", onPaneScroll, {
      passive: true,
      capture: true,
    });
    window.addEventListener("resize", scheduleFullSync, { passive: true });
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
            if (externalChange) scheduleFullSync();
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
        "open",
        "style",
        "class",
      ],
    });
    // Also watch direct ancestors individually (including `document.documentElement`,
    // never a body-wide subtree observer) so disabling/hiding/inerting an enclosing
    // `<fieldset>`, wrapper, or `<html>` updates invalid counts.
    if (mutationObserver) {
      for (
        let ancestor = observeRoot.parentElement;
        ancestor;
        ancestor = ancestor.parentElement
      ) {
        mutationObserver.observe(ancestor, {
          attributes: true,
          attributeFilter: [
            "hidden",
            "disabled",
            "inert",
            "open",
            "style",
            "class",
          ],
        });
      }
    }

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(scheduleFullSync);
    const observed = new Set<Element>();
    const observeResize = (el: Element | null) => {
      if (!resizeObserver || !el || observed.has(el)) return;
      observed.add(el);
      resizeObserver.observe(el);
    };
    observeResize(formEl);
    // Observe document.body so banners/notices above `<form>` resizing recompute
    // the scroll hairline and active section on window-scrolled pages (including
    // narrow `< 64rem` screens even when `#admin-content` is mounted).
    observeResize(document.body);
    let adminChildObserver: MutationObserver | null = null;
    const adminPane =
      navRef.current?.closest<HTMLElement>("#admin-content") ?? null;
    if (adminPane) {
      observeResize(adminPane);
      const observedAdminChildren = new Set<Element>();
      const syncAdminChildren = () => {
        const currentChildren = new Set(Array.from(adminPane.children));
        for (const child of observedAdminChildren) {
          if (!currentChildren.has(child)) {
            observedAdminChildren.delete(child);
            if (child !== formEl) {
              observed.delete(child);
              resizeObserver?.unobserve(child);
            }
          }
        }
        for (const child of currentChildren) {
          observedAdminChildren.add(child);
          observeResize(child);
        }
      };
      syncAdminChildren();
      if (typeof MutationObserver !== "undefined") {
        adminChildObserver = new MutationObserver(() => {
          syncAdminChildren();
          scheduleFullSync();
        });
        adminChildObserver.observe(adminPane, { childList: true });
      }
    }
    for (const header of document.querySelectorAll<HTMLElement>(
      "[data-sticky-header]",
    )) {
      observeResize(header);
    }

    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", scheduleScrollSync);
      document.removeEventListener("scroll", onPaneScroll, { capture: true });
      window.removeEventListener("resize", scheduleFullSync);
      window.removeEventListener("wheel", releaseLock);
      window.removeEventListener("touchmove", releaseLock);
      window.removeEventListener("keydown", onKeyDown);
      mutationObserver?.disconnect();
      adminChildObserver?.disconnect();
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
      scrollTargetBelowHeader(invalids[0]!, nav, true, targetSection);
    } else {
      scrollTargetBelowHeader(targetSection, nav, false, targetSection);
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
                className={`focus-visible:ring-accent-500 -ms-px flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 border-s-2 py-1.5 ps-3 pe-1 text-start text-[13px] leading-5 transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 ${
                  active
                    ? hasErrors
                      ? "border-red-600 font-semibold text-red-700 forced-colors:border-[Highlight]"
                      : "border-[color:var(--action-background)] font-semibold text-slate-900 forced-colors:border-[Highlight]"
                    : hasErrors
                      ? "border-transparent font-medium text-red-700 enabled:hover:border-red-300 enabled:hover:text-red-800"
                      : "border-transparent font-normal text-slate-600 enabled:hover:border-slate-400 enabled:hover:text-slate-900"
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

  const invalidSections = sections.filter(
    (section) => (invalidCounts[section.id] ?? 0) > 0,
  );
  const totalInvalidCount = invalidSections.reduce(
    (sum, section) => sum + (invalidCounts[section.id] ?? 0),
    0,
  );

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

      {/* Compact post-attempt error summary on viewports below `xl` where the outer
          margin rail is hidden. Deliberately takes no automatic focus so
          `useFormValidation`'s `focusFirstInvalid` remains the sole focus owner. */}
      {invalidSections.length > 0 && (
        <div
          data-form-error-summary=""
          className="no-print mb-4 rounded-lg border border-red-200 bg-red-50/90 px-3.5 py-2.5 text-sm text-red-900 xl:hidden"
        >
          <p role="status" className="font-semibold text-red-800">
            {copy.issuesInSection(totalInvalidCount)}
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {invalidSections.map((section) => {
              const count = invalidCounts[section.id] ?? 0;
              const descId = `${summaryId}-${section.id}-issues`;
              return (
                <Fragment key={section.id}>
                  <button
                    type="button"
                    data-form-summary-waypoint={section.id}
                    aria-describedby={descId}
                    onClick={() => handleSelectSection(section.id)}
                    className="focus-visible:ring-accent-500 inline-flex min-h-11 max-w-full min-w-0 items-center gap-1.5 rounded-md border border-red-300 bg-white px-2.5 py-1 text-left text-xs font-medium break-words text-red-800 transition hover:bg-red-50 focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:outline-hidden lg:min-h-8"
                  >
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {section.label}
                    </span>
                    <span className="shrink-0 rounded-full bg-red-100 px-1.5 py-0.5 text-[11px] font-semibold text-red-700">
                      {count}
                    </span>
                  </button>
                  <span id={descId} hidden>
                    {copy.issuesInSection(count)}
                  </span>
                </Fragment>
              );
            })}
          </div>
        </div>
      )}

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
