"use client";

import Link from "next/link";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { ArrowRightIcon, ChevronDownIcon } from "~/app/_components/icons";
import {
  notifyPopoverOpened,
  onPopoverFocusExit,
  onSiblingPopoverOpen,
  shouldIgnorePopoverEscape,
} from "~/app/_components/popover-escape";
import { useClampedPopover } from "~/app/_components/use-clamped-popover";

export type HeaderMenuItem = {
  href: string;
  label: string;
  /** Optional concise audience/context line shown under the label. */
  description?: string;
  /** Language of this label, which may fall back independently of the interface. */
  lang?: string;
  group?: string;
  separatorBefore?: boolean;
};

export type HeaderMenuAction = {
  href: string;
  label: string;
  lang?: string;
};

type HeaderMenuSection = {
  key: string;
  title?: string;
  separatorBefore: boolean;
  items: HeaderMenuItem[];
};

function groupHeaderMenuItems(items: HeaderMenuItem[]): HeaderMenuSection[] {
  const sections: HeaderMenuSection[] = [];
  for (const [index, item] of items.entries()) {
    const previousItem = items[index - 1];
    const previousSection = sections[sections.length - 1];
    const groupChanged = item.group !== previousItem?.group;
    const startsNewSection =
      !previousSection || Boolean(item.separatorBefore) || groupChanged;
    if (startsNewSection) {
      sections.push({
        key: `${index}-${item.group ?? item.href}`,
        title: item.group && groupChanged ? item.group : undefined,
        separatorBefore: Boolean(item.separatorBefore && sections.length > 0),
        items: [item],
      });
    } else {
      previousSection.items.push(item);
    }
  }
  return sections;
}

type HeaderMenuGroupValue = {
  openId: string | null;
  setOpenId: (id: string | null) => void;
};

const HeaderMenuGroupContext = createContext<HeaderMenuGroupValue | null>(null);
const HeaderMenuCloseContext = createContext<() => void>(() => undefined);

export function useHeaderMenuClose() {
  return useContext(HeaderMenuCloseContext);
}

export function HeaderMenuGroup({
  children,
  className,
  label,
}: {
  children: ReactNode;
  className?: string;
  label?: string;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <HeaderMenuGroupContext.Provider value={{ openId, setOpenId }}>
      <nav aria-label={label} className={className}>
        {children}
      </nav>
    </HeaderMenuGroupContext.Provider>
  );
}

/**
 * Compact navigation disclosure shared by the public header and custom pages.
 * It keeps its panel inside the viewport, closes sibling menus, and restores
 * focus to the trigger when dismissed with Escape. `compact` restores the
 * legacy desktop control height; mobile headers retain the 44px touch target.
 */
export function HeaderMenu({
  label,
  items,
  footerAction,
  tone = "secondary",
  align = "left",
  className,
  showDisclosure = true,
  children,
  panelWidth = "content",
  compact = false,
}: {
  label: string;
  items: HeaderMenuItem[];
  /** Optional emphasized footer link anchored beneath a hairline divider (e.g. Sign In). */
  footerAction?: HeaderMenuAction;
  tone?: "primary" | "secondary" | "ghost";
  align?: "left" | "right";
  className?: string;
  showDisclosure?: boolean;
  children?: ReactNode;
  panelWidth?: "content" | "wide";
  compact?: boolean;
}) {
  const id = useId();
  const group = useContext(HeaderMenuGroupContext);
  const panelId = `${id}-panel`;
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const focusPanelOnOpenRef = useRef(false);
  const [localOpen, setLocalOpen] = useState(false);
  const open = group ? group.openId === id : localOpen;
  const panelRef = useClampedPopover<HTMLDivElement>(open);
  const close = useCallback(() => {
    focusPanelOnOpenRef.current = false;
    if (group) group.setOpenId(null);
    else setLocalOpen(false);
  }, [group]);

  useEffect(() => {
    if (!open || !rootRef.current) return;
    const root = rootRef.current;
    notifyPopoverOpened(root);

    if (focusPanelOnOpenRef.current) {
      focusPanelOnOpenRef.current = false;
      const firstFocusable = panelRef.current?.querySelector<HTMLElement>(
        'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
      );
      (firstFocusable ?? panelRef.current)?.focus();
    }

    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!root.contains(event.target as Node)) close();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (shouldIgnorePopoverEscape(root, event)) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      triggerRef.current?.focus();
    };
    const offSibling = onSiblingPopoverOpen(root, close);
    const offFocusExit = onPopoverFocusExit(root, close);

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      offSibling();
      offFocusExit();
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [close, open, panelRef]);

  if (items.length === 0 && !children && !footerAction) return null;

  const sections = groupHeaderMenuItems(items);

  const toggle = (fromKeyboard: boolean) => {
    const next = !open;
    focusPanelOnOpenRef.current = next && fromKeyboard;
    if (group) group.setOpenId(next ? id : null);
    else setLocalOpen(next);
  };

  return (
    <div
      ref={rootRef}
      className={`relative max-w-full shrink-0 ${className ?? ""}`}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={(event) => toggle(event.detail === 0)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            toggle(true);
          }
        }}
        className={`flex max-w-full cursor-pointer items-center gap-1.5 whitespace-normal ${
          tone === "ghost"
            ? `focus-visible:ring-focus-ring rounded-md px-2.5 text-[13px] font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-950 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden ${
                compact ? "min-h-11 lg:min-h-8" : "min-h-11"
              }`
            : `btn-sm gap-2 ${
                compact ? "min-h-11 lg:min-h-8 lg:py-0" : "min-h-11"
              } ${tone === "primary" ? "btn-primary" : "btn-secondary"}`
        }`}
      >
        <span className="min-w-0 break-words">{label}</span>
        {showDisclosure ? (
          <ChevronDownIcon
            className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${
              tone === "primary" ? "text-white/80" : "text-slate-500"
            } ${open ? "rotate-180" : ""}`}
          />
        ) : null}
      </button>

      {open ? (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          tabIndex={-1}
          aria-label={label}
          className={`popover-surface scrollbar-hidden absolute z-30 max-w-[calc(100vw-2rem)] min-w-[min(14rem,calc(100vw-2rem))] overflow-y-auto overscroll-contain p-1.5 focus:outline-hidden ${
            compact
              ? "mt-3 max-h-[calc(100dvh-8.75rem)] lg:mt-5 lg:max-h-[calc(100dvh-5.25rem)]"
              : "mt-2 max-h-[calc(100dvh-4.5rem)]"
          } ${panelWidth === "wide" ? "w-64" : "w-max"} ${
            align === "right" ? "end-0" : "start-0"
          }`}
        >
          <HeaderMenuCloseContext.Provider value={close}>
            {sections.length > 0 ? (
              <div className="flex flex-col">
                {sections.map((section, sectionIndex) => (
                  <div
                    key={section.key}
                    className={
                      section.separatorBefore
                        ? section.title
                          ? "mt-1.5 border-t border-slate-100 pt-4.5 lg:pt-3.5"
                          : "mt-1.5 border-t border-slate-100 pt-1.5"
                        : sectionIndex > 0
                          ? "mt-2"
                          : section.title
                            ? "pt-3 lg:pt-2"
                            : undefined
                    }
                  >
                    {section.title ? (
                      <p className="px-3 pt-1 pb-0.5 text-[11px] font-semibold tracking-wider text-slate-600 uppercase lg:pb-1.5">
                        {section.title}
                      </p>
                    ) : null}
                    <div className="grid gap-0.5">
                      {section.items.map((item) => (
                        <Link
                          key={item.href}
                          href={item.href}
                          lang={item.lang}
                          onClick={close}
                          className={`focus-visible:ring-focus-ring flex min-h-11 flex-col justify-center rounded-lg px-3 py-2 text-sm leading-snug font-medium whitespace-normal text-slate-700 transition-colors hover:bg-slate-100/80 hover:text-slate-950 focus-visible:ring-2 focus-visible:outline-hidden lg:min-h-8 lg:py-1.5 ${
                            item.group ? "mx-1.5" : ""
                          }`}
                        >
                          <span>{item.label}</span>
                          {item.description ? (
                            <span className="mt-0.5 text-xs leading-4 font-normal text-slate-600">
                              {item.description}
                            </span>
                          ) : null}
                        </Link>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            {children ? (
              <div
                className={
                  sections.length > 0
                    ? `mt-1.5 border-t border-slate-100 px-2 pt-3 ${
                        footerAction ? "pb-1.5" : "pb-2"
                      }`
                    : `px-2 pt-2 ${footerAction ? "pb-1.5" : "pb-2"}`
                }
              >
                {children}
              </div>
            ) : null}
            {footerAction ? (
              <div
                className={
                  children
                    ? "border-t border-slate-100 pt-1.5"
                    : sections.length > 0
                      ? "mt-1.5 border-t border-slate-100 pt-1.5"
                      : undefined
                }
              >
                <Link
                  href={footerAction.href}
                  lang={footerAction.lang}
                  onClick={close}
                  className="group/footer focus-visible:ring-focus-ring text-accent-700 hover:bg-accent-50/70 hover:text-accent-800 flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm leading-snug font-semibold whitespace-normal transition-colors focus-visible:ring-2 focus-visible:outline-hidden lg:min-h-8 lg:py-1.5"
                >
                  <span className="min-w-0 break-words">
                    {footerAction.label}
                  </span>
                  <ArrowRightIcon className="h-3.5 w-3.5 shrink-0 opacity-85 transition-transform duration-150 motion-safe:group-hover/footer:translate-x-0.5 motion-reduce:transition-none rtl:rotate-180 motion-safe:rtl:group-hover/footer:-translate-x-0.5" />
                </Link>
              </div>
            ) : null}
          </HeaderMenuCloseContext.Provider>
        </div>
      ) : null}
    </div>
  );
}
