"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/**
 * Navigation link with active-state styling. `exact` matches the pathname exactly
 * (use it for index routes like "/admin"); otherwise a route and its children match.
 */
export function NavLink({
  href,
  label,
  exact = false,
  className = "",
  badgeCount,
  badgeLabel,
}: {
  href: string;
  label: string;
  exact?: boolean;
  /** Optional context-specific sizing without duplicating active-link behavior. */
  className?: string;
  /** Pending queue count. Shown only when strictly positive (> 0). */
  badgeCount?: number;
  /** Accessible text describing the pending count (e.g. "3 pending"). */
  badgeLabel?: string;
}) {
  const pathname = usePathname();
  const active = exact
    ? pathname === href
    : pathname === href || pathname.startsWith(`${href}/`);
  const showBadge = badgeCount != null && badgeCount > 0;

  return (
    <div className="relative flex items-center">
      <Link
        href={href}
        prefetch={false}
        aria-current={active ? "page" : undefined}
        aria-label={
          showBadge && badgeLabel ? `${label} (${badgeLabel})` : undefined
        }
        className={`nav-link w-full ${showBadge ? "pe-12" : ""} ${active ? "nav-link-active" : ""} ${className}`}
      >
        <span className="min-w-0 flex-1">{label}</span>
      </Link>
      {showBadge && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute end-3 shrink-0 rounded-full border border-transparent bg-amber-100 px-1.5 py-0.5 text-[11px] leading-none font-semibold text-amber-900 tabular-nums forced-colors:border-[CanvasText] forced-colors:bg-[Canvas] forced-colors:text-[CanvasText]"
        >
          {badgeCount > 99 ? "99+" : badgeCount}
        </span>
      )}
    </div>
  );
}
