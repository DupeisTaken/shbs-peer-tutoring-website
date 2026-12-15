import Link from "next/link";

import { ArrowRightIcon } from "~/app/_components/icons";
import type { LandingHeroAction } from "~/lib/signed-in-landing-links";

export type LandingHeroInfoItem = {
  href: string;
  label: string;
  /** BCP-47 language tag when label falls back independently of active UI locale (#1060). */
  lang?: string;
};

/**
 * Hero participation/workspace buttons and guest Sign In row for Program Home (`/`).
 *
 * All buttons size naturally to their label (`w-auto max-w-full`) and wrap cleanly
 * across desktop and mobile without forced full-width stretching.
 */
export function LandingHeroActions({
  primary,
  secondary,
  signInAction,
  returningMemberLabel,
  centered = true,
}: {
  primary: LandingHeroAction;
  secondary: LandingHeroAction[];
  signInAction: LandingHeroAction | null;
  returningMemberLabel: string;
  /** Mirrors `GradientTitle`'s `centered={!heroImageId}` alignment. */
  centered?: boolean;
}) {
  return (
    <div className="mt-6 sm:mt-7">
      <div
        className={`flex flex-wrap items-center gap-2.5 sm:gap-3 ${
          centered ? "justify-center" : "justify-start"
        }`}
      >
        <Link
          href={primary.href}
          className={`${
            primary.tone === "primary" ? "btn-primary" : "btn-secondary"
          } group min-h-11 max-w-full px-3.5 text-center whitespace-normal shadow-2xs lg:min-h-10`}
        >
          <span>{primary.label}</span>
          <ArrowRightIcon className="h-4 w-4 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transform-none rtl:rotate-180 rtl:group-hover:-translate-x-0.5" />
        </Link>
        {secondary.map((action) => (
          <Link
            key={action.href}
            href={action.href}
            className={`${
              action.tone === "primary"
                ? "btn-primary"
                : "btn-secondary hover:border-slate-400/80"
            } min-h-11 max-w-full px-3.5 text-center whitespace-normal shadow-2xs lg:min-h-10`}
          >
            {action.label}
          </Link>
        ))}
      </div>

      {signInAction && (
        <div
          className={`mt-5 flex flex-wrap items-center gap-x-3 gap-y-2 ${
            centered ? "justify-center" : "justify-start"
          }`}
        >
          <span className="text-sm text-slate-600">{returningMemberLabel}</span>
          <Link
            href={signInAction.href}
            className="group border-accent-300/80 text-accent-800 hover:border-accent-400 hover:bg-accent-50/70 focus-visible:ring-accent-500 inline-flex min-h-11 max-w-full items-center justify-center gap-1.5 rounded-full border bg-white px-3.5 py-1.5 text-center text-sm font-semibold whitespace-normal shadow-2xs transition-[background-color,border-color,color] duration-150 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-9 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-offset-2 forced-colors:focus-visible:outline-[CanvasText]"
          >
            <span>{signInAction.label}</span>
            <ArrowRightIcon className="h-3.5 w-3.5 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transform-none rtl:rotate-180 rtl:group-hover:-translate-x-0.5" />
          </Link>
        </div>
      )}
    </div>
  );
}

/**
 * Clean horizontal Program Information & guest Viewer strip placed directly
 * beneath the hero section and above the feature cards.
 */
export function LandingInfoBand({
  infoItems,
  viewerAction,
  programInfoLabel,
  infoNavLabel,
}: {
  infoItems: LandingHeroInfoItem[];
  viewerAction: LandingHeroAction | null;
  programInfoLabel: string;
  infoNavLabel: string;
}) {
  if (infoItems.length === 0 && !viewerAction) return null;

  return (
    <div className="border-b border-slate-200/80 bg-white">
      {infoItems.length > 0 && (
        <div className="mx-auto max-w-5xl px-4 py-2.5 sm:py-3">
          <nav
            aria-label={infoNavLabel}
            className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-sm"
          >
            <span className="text-center font-semibold text-slate-500">
              {programInfoLabel}
            </span>
            <span
              aria-hidden="true"
              className="hidden h-4 w-px bg-slate-200 lg:inline-block"
            />
            <ul className="flex flex-wrap items-center justify-center gap-x-5 gap-y-1">
              {infoItems.map((item) => (
                <li key={item.href} className="max-w-full">
                  <Link
                    href={item.href}
                    lang={item.lang}
                    className="hover:text-accent-800 focus-visible:ring-accent-500 inline-flex min-h-11 max-w-full min-w-11 items-center justify-center rounded-sm text-center text-sm font-medium text-slate-700 transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-8 lg:min-w-0 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-offset-2 forced-colors:focus-visible:outline-[CanvasText]"
                  >
                    {item.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        </div>
      )}

      {viewerAction && (
        <div className="mx-auto max-w-4xl px-4">
          <div
            className={`flex flex-wrap items-center justify-center gap-x-3 gap-y-2 py-3 ${
              infoItems.length > 0 ? "border-t border-slate-100" : ""
            }`}
          >
            {viewerAction.description && (
              <span className="text-center text-sm text-slate-600">
                {viewerAction.description}
              </span>
            )}
            <Link
              href={viewerAction.href}
              className="group border-accent-300/80 text-accent-800 hover:border-accent-400 hover:bg-accent-50/70 focus-visible:ring-accent-500 inline-flex min-h-11 max-w-full items-center justify-center gap-1.5 rounded-full border bg-white px-3.5 py-1.5 text-center text-sm font-semibold whitespace-normal shadow-2xs transition-[background-color,border-color,color] duration-150 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-9 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-offset-2 forced-colors:focus-visible:outline-[CanvasText]"
            >
              <span>{viewerAction.label}</span>
              <ArrowRightIcon className="h-3.5 w-3.5 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transform-none rtl:rotate-180 rtl:group-hover:-translate-x-0.5" />
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
