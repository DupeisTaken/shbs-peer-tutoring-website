"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useTranslations } from "next-intl";

import {
  THEMES,
  DEFAULT_THEME,
  THEME_COOKIE,
  isTheme,
  type Theme,
} from "~/lib/theme";
import { useClampedPopover } from "~/app/_components/use-clamped-popover";
import { useHeaderMenuClose } from "~/app/_components/header-menu";
import {
  notifyPopoverOpened,
  onPopoverFocusExit,
  onSiblingPopoverOpen,
  shouldIgnorePopoverEscape,
} from "~/app/_components/popover-escape";

/**
 * Swatch per theme: a circle split diagonally ("/") into two true shades of the theme — a lighter
 * tone on one half and the deeper accent on the other (hard gradient stop at 50%, so each half is
 * a solid, accurate color). Uses literal palette utilities so swatches show real theme colors.
 */
const SWATCH: Record<Theme, string> = {
  indigo: "bg-gradient-to-br from-indigo-400 from-50% to-indigo-700 to-50%",
  violet: "bg-gradient-to-br from-violet-400 from-50% to-violet-700 to-50%",
  emerald: "bg-gradient-to-br from-emerald-400 from-50% to-emerald-700 to-50%",
  rose: "bg-gradient-to-br from-rose-400 from-50% to-rose-700 to-50%",
  amber: "bg-gradient-to-br from-amber-400 from-50% to-amber-700 to-50%",
  sky: "bg-gradient-to-br from-sky-400 from-50% to-sky-700 to-50%",
};

/** The root attribute is SSR-owned, so React observes it as an external store after hydration. */
function readDocumentTheme(): Theme {
  const current = document.documentElement.dataset.theme;
  return isTheme(current) ? current : DEFAULT_THEME;
}

function subscribeToThemeChange(onStoreChange: () => void) {
  const observer = new MutationObserver(onStoreChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  return () => observer.disconnect();
}

/** Applies an explicit user choice and persists it for the next server render. */
function persistTheme(next: Theme) {
  document.documentElement.dataset.theme = next;
  const secureFlag =
    typeof window !== "undefined" && window.location.protocol === "https:"
      ? "; secure"
      : "";
  document.cookie = `${THEME_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax${secureFlag}`;
}

/**
 * Accent-theme picker: a swatch button that opens a small dialog of color swatches. Applies
 * instantly by setting `data-theme` on <html> and persists the choice in a cookie (read back SSR
 * by the root layout). State-controlled popover so the open/close is reliable.
 */
/**
 * `compact` preserves the original public desktop header sizing. Dashboard
 * headers use `compactAtDesktop` so mobile keeps a touch-sized target.
 */
export function ThemeSwitcher({
  embedded = false,
  compact = false,
  compactAtDesktop = false,
}: {
  embedded?: boolean;
  compact?: boolean;
  compactAtDesktop?: boolean;
}) {
  const t = useTranslations();
  const panelId = useId();
  // The server snapshot avoids a hydration mismatch; the client reads the root attribute after
  // hydration, and observes changes made by this control or another theme-aware surface.
  const theme = useSyncExternalStore(
    subscribeToThemeChange,
    readDocumentTheme,
    () => DEFAULT_THEME,
  );
  const [open, setOpen] = useState(false);
  const closeHeaderMenu = useHeaderMenuClose();
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const swatchRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const focusActiveOnOpenRef = useRef(false);
  const panelRef = useClampedPopover<HTMLDivElement>(open);

  // Close on outside click, sibling popover open, confirmed Tab-out, or Escape while open.
  useEffect(() => {
    if (!open || !ref.current) return;
    const root = ref.current;
    notifyPopoverOpened(root);

    if (focusActiveOnOpenRef.current) {
      focusActiveOnOpenRef.current = false;
      const activeIndex = Math.max(0, THEMES.indexOf(theme));
      swatchRefs.current[activeIndex]?.focus();
    }

    const close = () => {
      focusActiveOnOpenRef.current = false;
      setOpen(false);
    };
    const onDown = (e: PointerEvent) => {
      if (!root.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (shouldIgnorePopoverEscape(root, e)) return;
      e.preventDefault();
      e.stopPropagation();
      close();
      triggerRef.current?.focus();
    };
    const offSibling = onSiblingPopoverOpen(root, close);
    const offFocusExit = onPopoverFocusExit(root, close);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      offSibling();
      offFocusExit();
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, theme]);

  const apply = (next: Theme) => {
    setOpen(false);
    closeHeaderMenu();
    persistTheme(next);
    triggerRef.current?.focus();
  };

  const handleSwatchKeyDown = (
    index: number,
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.nativeEvent.isComposing ||
      event.defaultPrevented
    ) {
      return;
    }
    const keys = [
      "ArrowRight",
      "ArrowLeft",
      "ArrowDown",
      "ArrowUp",
      "Home",
      "End",
    ];
    if (!keys.includes(event.key)) return;
    event.preventDefault();

    const count = THEMES.length;
    const isRtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const cols = 3;
    let nextIndex = index;

    if (event.key === "ArrowRight") {
      nextIndex = (index + (isRtl ? -1 : 1) + count) % count;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index + (isRtl ? 1 : -1) + count) % count;
    } else if (event.key === "ArrowDown") {
      nextIndex = (index + cols) % count;
    } else if (event.key === "ArrowUp") {
      nextIndex = (index - cols + count) % count;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = count - 1;
    }

    swatchRefs.current[nextIndex]?.focus();
  };

  const swatches = (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(2.75rem,1fr))] gap-2 forced-colors:grid-cols-2">
      {THEMES.map((th, index) => {
        const selected = theme === th;
        const label = t(`components.theme.names.${th}`);
        return (
          <button
            key={th}
            ref={(el) => {
              swatchRefs.current[index] = el;
            }}
            type="button"
            aria-label={label}
            aria-pressed={selected}
            title={label}
            onClick={() => apply(th)}
            onKeyDown={(event) => handleSwatchKeyDown(index, event)}
            className={`focus-visible:ring-focus-ring flex h-11 w-11 items-center justify-center justify-self-center rounded-full border-2 border-transparent ring-2 transition focus-visible:ring-offset-2 focus-visible:outline-hidden forced-colors:w-full forced-colors:gap-1 forced-colors:rounded-lg forced-colors:px-2 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-offset-2 forced-colors:focus-visible:outline-[CanvasText] ${SWATCH[th]} ${
              selected
                ? "ring-slate-800 forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText] forced-colors:outline-2 forced-colors:outline-offset-2 forced-colors:outline-[Highlight]"
                : "ring-transparent hover:ring-slate-300 forced-colors:border-[ButtonText] forced-colors:hover:border-[Highlight]"
            }`}
          >
            {selected && (
              <span
                aria-hidden="true"
                className="text-xs font-bold text-white drop-shadow-sm forced-colors:text-[HighlightText] forced-colors:drop-shadow-none"
              >
                ✓
              </span>
            )}
            <span className="sr-only forced-colors:not-sr-only forced-colors:truncate forced-colors:text-xs forced-colors:font-medium">
              {label}
            </span>
          </button>
        );
      })}
    </div>
  );

  if (embedded) {
    return (
      <fieldset>
        <legend className="mb-2 text-xs font-semibold tracking-wide text-slate-600 uppercase">
          {t("components.theme.label")}
        </legend>
        {swatches}
      </fieldset>
    );
  }

  return (
    <div ref={ref} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-label={t("components.theme.label")}
        title={t("components.theme.label")}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={(event) => {
          const next = !open;
          focusActiveOnOpenRef.current = next && event.detail === 0;
          setOpen(next);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            focusActiveOnOpenRef.current = true;
            setOpen(true);
          }
        }}
        className={`group/theme focus-visible:ring-focus-ring flex items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-offset-2 forced-colors:focus-visible:outline-[CanvasText] ${
          compact
            ? "h-8 w-8"
            : compactAtDesktop
              ? "h-11 w-11 lg:h-8 lg:w-8"
              : "h-11 w-11"
        }`}
      >
        <span className="flex h-9 w-9 items-center justify-center rounded-full border border-slate-200/90 bg-slate-100/80 transition group-hover/theme:border-slate-300 group-hover/theme:bg-slate-200/70 forced-colors:border-[ButtonText] forced-colors:bg-[ButtonFace] lg:h-8 lg:w-8">
          <span
            className={`h-[17px] w-[17px] rounded-full border border-transparent ring-1 ring-slate-900/15 forced-colors:border-[ButtonText] forced-colors:bg-[Highlight] ${SWATCH[theme]}`}
          />
        </span>
      </button>

      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label={t("components.theme.label")}
          className={`popover-surface scrollbar-hidden absolute start-0 z-30 w-[min(11rem,calc(100vw-2rem))] overflow-y-auto overscroll-contain p-3 forced-colors:w-[min(14rem,calc(100vw-2rem))] lg:start-auto lg:end-0 ${
            compact ? "mt-5" : compactAtDesktop ? "mt-3 lg:mt-5" : "mt-2"
          }`}
        >
          <p className="pb-2 text-xs font-medium text-slate-600">
            {t("components.theme.label")}
          </p>
          {swatches}
        </div>
      )}
    </div>
  );
}
