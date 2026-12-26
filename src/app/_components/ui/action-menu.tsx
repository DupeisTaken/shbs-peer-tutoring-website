"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ChevronDownIcon } from "~/app/_components/icons";
import { useIdentityChecking } from "~/app/_components/identity-curtain";
import { shouldIgnorePopoverEscape } from "~/app/_components/popover-escape";

export type ActionMenuItem = {
  id: string;
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  tone?: "default" | "danger";
  separatorBefore?: boolean;
  /** Hints assistive technology that choosing this action opens a dialog. */
  opensDialog?: boolean;
};

type MenuCoords = {
  top: number;
  left: number;
  maxHeight: number;
};

const VIEWPORT_GUTTER = 12;
const MENU_OFFSET = 6;

function isIgnoredNavKeyEvent(
  event: KeyboardEvent | ReactKeyboardEvent,
): boolean {
  const native =
    "nativeEvent" in event ? event.nativeEvent : event;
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

/**
 * Portal-mounted floating action menu for compact record headers (such as
 * `overflow-hidden` cards). Uses `.popover-surface`, rotating `ChevronDownIcon`,
 * Escape/outside-click dismissal, WAI-ARIA arrow-key navigation, and explicit
 * red rest styling for `tone="danger"` items.
 */
export function ActionMenu({
  label,
  ariaLabel,
  items,
  align = "right",
  className,
}: {
  label: string;
  ariaLabel?: string;
  items: readonly ActionMenuItem[];
  align?: "left" | "right";
  className?: string;
}) {
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const checkingIdentity = useIdentityChecking();
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const focusTargetOnOpen = useRef<"first" | "last" | null>(null);

  const visibleItems = items;
  const isOpen = open && visibleItems.length > 0;

  if (open && visibleItems.length === 0) {
    setOpen(false);
  }

  const restoreTriggerFocus = useCallback((preventScroll = false) => {
    const trigger = triggerRef.current;
    if (!trigger?.isConnected || trigger.disabled) return;
    if (preventScroll) {
      trigger.focus({ preventScroll: true });
    } else {
      trigger.focus();
    }
  }, []);

  const focusMenuItem = useCallback((position: "first" | "last") => {
    const enabled = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)',
      ) ?? [],
    );
    if (!enabled.length) return;
    (position === "first" ? enabled[0] : enabled[enabled.length - 1])?.focus();
  }, []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger) return;
    const triggerRect = trigger.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    // Close if the trigger scrolls completely out of the visible viewport so
    // the floating menu never hovers detached over scrolled content.
    if (
      triggerRect.width > 0 &&
      triggerRect.height > 0 &&
      (triggerRect.bottom < 0 || triggerRect.top > viewportHeight)
    ) {
      setOpen(false);
      return;
    }

    const menuWidth = menu && menu.offsetWidth > 0 ? menu.offsetWidth : 224;
    // Use scrollHeight (+ border) rather than clamped offsetHeight so upward
    // flips stay accurate across resizes and scrolls.
    const menuHeight =
      menu && menu.scrollHeight > 0 ? menu.scrollHeight + 2 : 200;

    let left =
      align === "right" ? triggerRect.right - menuWidth : triggerRect.left;
    if (left + menuWidth > viewportWidth - VIEWPORT_GUTTER) {
      left = viewportWidth - VIEWPORT_GUTTER - menuWidth;
    }
    if (left < VIEWPORT_GUTTER) {
      left = VIEWPORT_GUTTER;
    }

    const spaceBelow =
      viewportHeight - triggerRect.bottom - MENU_OFFSET - VIEWPORT_GUTTER;
    const spaceAbove = triggerRect.top - MENU_OFFSET - VIEWPORT_GUTTER;
    const openUpward = spaceBelow < menuHeight && spaceAbove > spaceBelow;

    const maxHeight = Math.max(
      140,
      Math.floor(openUpward ? spaceAbove : spaceBelow),
    );
    const renderedHeight = Math.min(menuHeight, maxHeight);
    const top = openUpward
      ? Math.max(
          VIEWPORT_GUTTER,
          triggerRect.top - MENU_OFFSET - renderedHeight,
        )
      : triggerRect.bottom + MENU_OFFSET;

    setCoords({ top, left, maxHeight });
  }, [align]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
    if (focusTargetOnOpen.current) {
      const target = focusTargetOnOpen.current;
      focusTargetOnOpen.current = null;
      focusMenuItem(target);
    }
  }, [isOpen, updatePosition, focusMenuItem, visibleItems.length]);

  useEffect(() => {
    if (!isOpen) return;

    const onOutsidePointer = (event: PointerEvent) => {
      if (checkingIdentity) return;
      const target = event.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      focusTargetOnOpen.current = null;
      setOpen(false);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (checkingIdentity || isIgnoredNavKeyEvent(event)) return;
      if (shouldIgnorePopoverEscape(menuRef.current, event)) return;
      event.preventDefault();
      event.stopPropagation();
      focusTargetOnOpen.current = null;
      restoreTriggerFocus();
      setOpen(false);
    };

    const onViewportScroll = (event: Event) => {
      if (event.target === menuRef.current) return;
      updatePosition();
    };
    const onResize = () => updatePosition();

    document.addEventListener("pointerdown", onOutsidePointer);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onViewportScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onOutsidePointer);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onViewportScroll, true);
    };
  }, [isOpen, checkingIdentity, restoreTriggerFocus, updatePosition]);

  if (visibleItems.length === 0) return null;

  const openMenu = (focusTarget: "first" | "last" | null) => {
    focusTargetOnOpen.current = focusTarget;
    setPortalTarget(triggerRef.current?.closest("dialog") ?? document.body);
    setOpen(true);
  };

  const handleTriggerKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (checkingIdentity || isIgnoredNavKeyEvent(event)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const target = event.key === "ArrowUp" ? "last" : "first";
      if (isOpen) {
        focusMenuItem(target);
      } else {
        openMenu(target);
      }
    } else if (event.key === "Escape" && isOpen) {
      if (shouldIgnorePopoverEscape(menuRef.current, event.nativeEvent)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      focusTargetOnOpen.current = null;
      restoreTriggerFocus(true);
      setOpen(false);
    } else if (event.key === "Tab" && isOpen) {
      focusTargetOnOpen.current = null;
      setOpen(false);
    }
  };

  const handleTriggerClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (checkingIdentity) return;
    if (isOpen) {
      focusTargetOnOpen.current = null;
      setOpen(false);
    } else {
      // Keyboard activation (`detail === 0`) moves focus into the menu; mouse
      // click opens cleanly without adding a synthetic focus ring.
      openMenu(event.detail === 0 ? "first" : null);
    }
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (checkingIdentity || isIgnoredNavKeyEvent(event)) return;
    if (event.key === "Escape") {
      if (shouldIgnorePopoverEscape(menuRef.current, event.nativeEvent)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      focusTargetOnOpen.current = null;
      restoreTriggerFocus(true);
      setOpen(false);
      return;
    }

    if (event.key === "Tab") {
      // Restore focus synchronously to the trigger before closing (without
      // calling preventDefault) so native Tab / Shift+Tab advances from the
      // trigger's real DOM position rather than the portal mount point.
      focusTargetOnOpen.current = null;
      restoreTriggerFocus(true);
      setOpen(false);
      return;
    }

    const enabled = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)',
      ) ?? [],
    );
    if (!enabled.length) return;
    const currentIndex = enabled.indexOf(
      document.activeElement as HTMLButtonElement,
    );

    if (event.key === "ArrowDown") {
      event.preventDefault();
      enabled[(currentIndex + 1) % enabled.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prevIndex =
        currentIndex === -1
          ? enabled.length - 1
          : (currentIndex - 1 + enabled.length) % enabled.length;
      enabled[prevIndex]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      enabled[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      enabled[enabled.length - 1]?.focus();
    }
  };

  const handleItemSelect = (item: ActionMenuItem) => {
    if (item.disabled || checkingIdentity) return;
    focusTargetOnOpen.current = null;
    // Restore focus to the trigger first so if the chosen action opens a native
    // <dialog>, the dialog's own focus-return captures this visible trigger.
    restoreTriggerFocus();
    setOpen(false);
    item.onSelect();
  };

  const panel =
    isOpen && portalTarget
      ? createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            tabIndex={-1}
            aria-label={ariaLabel ?? label}
            data-identity-checking={checkingIdentity ? "" : undefined}
            inert={checkingIdentity}
            aria-hidden={checkingIdentity || undefined}
            onKeyDown={handleMenuKeyDown}
            style={{
              ...(coords
                ? {
                    position: "fixed" as const,
                    top: `${coords.top}px`,
                    left: `${coords.left}px`,
                    maxHeight: `${coords.maxHeight}px`,
                  }
                : {
                    position: "fixed" as const,
                    top: "-9999px",
                    left: "-9999px",
                  }),
              ...(checkingIdentity ? { visibility: "hidden" as const } : {}),
            }}
            className="popover-surface scrollbar-hidden z-30 w-max max-w-[calc(100vw-1.5rem)] min-w-[min(13.5rem,calc(100vw-1.5rem))] overflow-y-auto overscroll-contain p-1.5 focus:outline-hidden"
          >
            <div role="none" className="flex flex-col gap-0.5">
              {visibleItems.map((item, index) => {
                const danger = item.tone === "danger";
                return (
                  <div
                    key={item.id}
                    role="none"
                    className={
                      item.separatorBefore && index > 0
                        ? "mt-1 border-t border-slate-200/80 pt-1"
                        : undefined
                    }
                  >
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      aria-haspopup={item.opensDialog ? "dialog" : undefined}
                      disabled={item.disabled}
                      onClick={() => handleItemSelect(item)}
                      className={`flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-start text-sm font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-9 lg:py-1.5 ${
                        danger
                          ? "text-red-700 hover:bg-red-50/90 hover:text-red-800 focus-visible:ring-red-500 active:bg-red-100/80"
                          : "focus-visible:ring-accent-500 text-slate-700 hover:bg-slate-100 hover:text-slate-950 active:bg-slate-200/70"
                      }`}
                    >
                      {item.icon && (
                        <span
                          aria-hidden="true"
                          className={`shrink-0 ${
                            danger ? "text-red-600" : "text-slate-500"
                          }`}
                        >
                          {item.icon}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 break-words whitespace-normal sm:whitespace-nowrap">
                        {item.label}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>,
          portalTarget,
        )
      : null;

  return (
    <div className={`relative inline-flex shrink-0 ${className ?? ""}`}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        aria-label={ariaLabel}
        onKeyDown={handleTriggerKeyDown}
        onClick={handleTriggerClick}
        className="btn-secondary btn-sm min-h-11 gap-1.5 lg:min-h-8 lg:py-0"
      >
        <span>{label}</span>
        <ChevronDownIcon
          className={`h-3.5 w-3.5 shrink-0 text-slate-500 transition-transform duration-150 ${
            isOpen ? "rotate-180" : ""
          }`}
        />
      </button>
      {panel}
    </div>
  );
}
