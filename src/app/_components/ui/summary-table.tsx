"use client";

import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { useLocale, useTranslations } from "next-intl";
import { Modal } from "./modal";
import { Button } from "./button";
import { ProfileDialog } from "../profile-dialog";
import { useSort } from "../sortable";
import { sortTableChildren } from "./table-sorting";

const STICKY_SCROLL_PADDING_BUFFER = 8;

/** Summary cells stay brief; the last column owns every detail/editor entry.
 * The local scroll region preserves column relationships and keeps actions reachable.
 */
export function SummaryTable({
  label,
  children,
  className = "",
  sortable = false,
}: {
  label: string;
  children: ReactNode;
  className?: string;
  /** Information tables opt in; logs, paginated histories and manual rosters keep their owner. */
  sortable?: boolean;
}) {
  const sort = useSort();
  const locale = useLocale();
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const region = scrollRef.current;
    if (!region) return;

    const syncStickyScrollPadding = () => {
      const startCell =
        region.querySelector<HTMLElement>(".table-sticky-start");
      const endCell = region.querySelector<HTMLElement>(
        ".table-actions, .table-actions-heading",
      );

      const measureStickyWidth = (cell: HTMLElement | null): number => {
        if (!cell) return 0;
        if (getComputedStyle(cell).position !== "sticky") return 0;
        const width = Math.ceil(cell.getBoundingClientRect().width || cell.offsetWidth);
        return width > 0 ? width : 0;
      };

      const startWidth = measureStickyWidth(startCell);
      const endWidth = measureStickyWidth(endCell);

      if (startWidth > 0) {
        region.style.scrollPaddingInlineStart = `${startWidth + STICKY_SCROLL_PADDING_BUFFER}px`;
      } else {
        region.style.removeProperty("scroll-padding-inline-start");
      }
      if (endWidth > 0) {
        region.style.scrollPaddingInlineEnd = `${endWidth + STICKY_SCROLL_PADDING_BUFFER}px`;
      } else {
        region.style.removeProperty("scroll-padding-inline-end");
      }
    };

    syncStickyScrollPadding();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(syncStickyScrollPadding);
    observer?.observe(region);
    const startCell = region.querySelector<HTMLElement>(".table-sticky-start");
    const endCell = region.querySelector<HTMLElement>(
      ".table-actions, .table-actions-heading",
    );
    if (startCell) observer?.observe(startCell);
    if (endCell) observer?.observe(endCell);
    window.addEventListener("resize", syncStickyScrollPadding, {
      passive: true,
    });
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", syncStickyScrollPadding);
      region.style.removeProperty("scroll-padding-inline-start");
      region.style.removeProperty("scroll-padding-inline-end");
    };
  }, [children]);

  return (
    <div
      ref={scrollRef}
      className="summary-table-scroll"
      role="region"
      aria-label={label}
      tabIndex={0}
    >
      <table
        aria-label={label}
        className={`data-table summary-table ${className}`}
      >
        {sortable ? sortTableChildren(children, sort, locale) : children}
      </table>
    </div>
  );
}

/** Keep the same text-link treatment and touch area for all row actions. */
export function TableAction({
  variant = "standard",
  className = "",
  type = "button",
  ...props
}: ComponentProps<"button"> & { variant?: "standard" | "danger" }) {
  return (
    <button
      type={type}
      className={`table-action-link ${variant === "danger" ? "table-action-danger" : ""} ${className}`}
      {...props}
    />
  );
}

export function TableActions({ children }: { children: ReactNode }) {
  return (
    <td className="table-actions">
      <div className="table-action-list">{children}</div>
    </td>
  );
}

/** Detail content mounts only on demand; hidden rows do not run detail queries. */
export function TableDetails({
  label,
  title,
  children,
  longReader = false,
}: {
  label?: string;
  title: string;
  children: ReactNode;
  /** Large read details reuse the reachable header Close; short dialogs stay compact. */
  longReader?: boolean;
}) {
  const t = useTranslations("tablePatterns");
  const [open, setOpen] = useState(false);
  const text = label ?? t("details");
  const content = (
    <div className="space-y-4 text-start text-sm [overflow-wrap:anywhere] whitespace-normal">
      {children}
    </div>
  );
  return (
    <>
      <TableAction
        aria-label={`${text}: ${title}`}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {text}
      </TableAction>
      {open &&
        (longReader ? (
          <ProfileDialog
            title={title}
            size="wide"
            onClose={() => setOpen(false)}
          >
            {content}
          </ProfileDialog>
        ) : (
          <Modal
            title={title}
            wide
            onClose={() => setOpen(false)}
            footer={
              <Button data-dialog-autofocus onClick={() => setOpen(false)}>
                {t("close")}
              </Button>
            }
          >
            {content}
          </Modal>
        ))}
    </>
  );
}
