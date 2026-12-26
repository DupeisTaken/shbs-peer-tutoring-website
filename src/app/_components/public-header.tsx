"use client";

import Link from "next/link";
import type { MouseEvent, ReactNode } from "react";
import { useTranslations } from "next-intl";
import { BackButton, useBackNavigation } from "./back-button";
import { BrandMark } from "./brand-mark";
import { useBranding } from "./branding-provider";
import { HelpLink } from "./help-link";
import { ChevronLeftIcon } from "./icons";
import { LanguageSwitcher } from "./language-switcher";
import { ThemeSwitcher } from "./theme-switcher";
import { WorkspaceHeaderFrame } from "./workspace-header-frame";

function useOptionalCommonLabel(
  key: "skipToContent" | "goBack",
  override?: string,
  useDefault = false,
  fallback = "",
): string | undefined {
  let translated: string | undefined;
  try {
    // Runs unconditionally; isolated unit tests without NextIntlClientProvider fall back cleanly.
    const t = useTranslations("common");
    translated = t(key);
  } catch {
    translated = undefined;
  }
  if (override !== undefined) return override || undefined;
  return useDefault ? (translated ?? fallback) : undefined;
}

/** The frame is also used by local gallery examples; production utilities keep
 * their existing preference behavior and one instance per page. */
export function PublicHeader({
  href = "/",
  navigation,
  trailingAction,
  title,
  linkTitle,
  hideTitle = false,
  sticky = true,
  skipLabel,
  defaultSkipLabel = false,
  skipToId = "main-content",
  showHelp = true,
  showBack = false,
  backHref,
  backLabel,
}: {
  /** Destination for clicking the PT logo and title (defaults to Program Home `/`). */
  href?: string;
  navigation?: ReactNode;
  /** Optional primary menu/action anchored to the far right (e.g. Sign In & Join on Program Home). */
  trailingAction?: ReactNode;
  /** Optional location title beside the PT logo (defaults to configured APP_TITLE). */
  title?: string;
  /** Optional tooltip title for the brand link (defaults to `title`). */
  linkTitle?: string;
  /** Hide visible title text beside the logo while keeping an accessible name. */
  hideTitle?: boolean;
  sticky?: boolean;
  skipLabel?: string;
  /** Render the localized default skip-to-content link when `skipLabel` is omitted. */
  defaultSkipLabel?: boolean;
  skipToId?: string;
  showHelp?: boolean;
  /** Show `<` back navigation: a unified subtle `< [Logo] Title` button on desktop (`lg+`) and a compact left circular `<` button on mobile (`<lg`). */
  showBack?: boolean;
  /** Fallback route for back navigation when no prior in-app history exists (defaults to `href`). */
  backHref?: string;
  /** Accessible label/tooltip for the mobile `<` back button (defaults to translated `common.goBack`). */
  backLabel?: string;
}) {
  const { APP_TITLE } = useBranding();
  const navigateBack = useBackNavigation(backHref ?? href);
  const resolvedSkipLabel = useOptionalCommonLabel(
    "skipToContent",
    skipLabel,
    defaultSkipLabel,
    "Skip to main content",
  );
  const resolvedBackLabel = useOptionalCommonLabel(
    "goBack",
    backLabel,
    true,
    "Go back",
  );
  const isConfiguredBrand = title === undefined || title === APP_TITLE;
  return (
    <PublicHeaderFrame
      href={href}
      title={title ?? APP_TITLE}
      isBrandTitle={isConfiguredBrand}
      linkTitle={linkTitle}
      hideTitle={hideTitle}
      back={
        showBack ? (
          <BackButton fallbackHref={backHref ?? href} label={backLabel} />
        ) : undefined
      }
      desktopBackLabel={showBack ? resolvedBackLabel : undefined}
      onDesktopBack={showBack ? navigateBack : undefined}
      navigation={navigation}
      trailingAction={trailingAction}
      sticky={sticky}
      skipLabel={resolvedSkipLabel}
      skipToId={skipToId}
      help={showHelp ? <HelpLink /> : undefined}
      language={<LanguageSwitcher compactAtDesktop />}
      theme={<ThemeSwitcher compactAtDesktop />}
    />
  );
}

/** Balanced, tidy public header: on desktop (`lg+`), subpages unify `< [PT] Title` into one
 * calm borderless back button (mirroring the signed-in `[PT] Title ⌄` switcher); on mobile (`<lg`),
 * row 1 keeps `[PT] Title` centered with an optional left circular `<` button balanced by a
 * trailing spacer. Optional navigation sits beside the title on desktop or left on mobile row 2,
 * and ?, Theme, Language, plus an optional far-right action/menu stay grouped together. */
export function PublicHeaderFrame({
  href = "/",
  back,
  desktopBackLabel,
  onDesktopBack,
  navigation,
  trailingAction,
  title,
  isBrandTitle = false,
  linkTitle,
  hideTitle = false,
  help,
  language,
  theme,
  sticky = true,
  skipLabel,
  skipToId = "main-content",
}: {
  href?: string;
  /** Mobile (`<lg`) left-slot `<` control; also enables the subtle unified `< [PT] Title` button at `lg+`. */
  back?: ReactNode;
  /** Desktop-only `sr-only` back context announced on the unified `< [PT] Title` lockup. */
  desktopBackLabel?: string;
  /** Handler invoked when clicking the unified `< [PT] Title` button on desktop (`lg+`). */
  onDesktopBack?: () => void;
  title: string;
  /** Marks the title as the explicit configured program brand (disables machine translation). */
  isBrandTitle?: boolean;
  linkTitle?: string;
  hideTitle?: boolean;
  help?: ReactNode;
  language: ReactNode;
  theme: ReactNode;
  navigation?: ReactNode;
  trailingAction?: ReactNode;
  sticky?: boolean;
  skipLabel?: string;
  skipToId?: string;
}) {
  const handleBrandClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!onDesktopBack) return;
    // Preserve native new-tab / modified clicks on the underlying `<Link href={href}>`.
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    // At desktop (`lg+`, >= 1024px) the unified `< [Logo] Title` button owns back navigation;
    // below `lg` the dedicated left circular `<` button owns back while the centered logo goes to `href`.
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(min-width: 1024px)").matches
    ) {
      event.preventDefault();
      onDesktopBack();
    }
  };

  const brandLink = (
    <Link
      href={href}
      title={linkTitle ?? title}
      aria-label={hideTitle ? title : undefined}
      onClick={onDesktopBack ? handleBrandClick : undefined}
      className={`group/brand focus-visible:ring-focus-ring flex min-h-11 max-w-full min-w-0 items-center gap-2.5 rounded-lg py-1 ps-1 pe-2 text-xl font-bold tracking-tight text-slate-900 transition hover:bg-slate-100/80 hover:text-slate-800 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-8 lg:shrink-0 lg:text-lg ${
        back
          ? "lg:-my-0.5 lg:-ms-2 lg:rounded-xl lg:py-1.5 lg:ps-2 lg:pe-3 lg:hover:bg-slate-100/90 lg:active:bg-slate-200/70"
          : "lg:-ms-1"
      }`}
    >
      {back && !hideTitle ? (
        <span className="sr-only hidden lg:inline">
          {desktopBackLabel ?? "Go back"}:{" "}
        </span>
      ) : null}
      <span className="inline-flex shrink-0 items-center gap-1.5">
        {back ? (
          <span
            aria-hidden="true"
            className="hidden text-slate-500 transition duration-150 motion-safe:group-hover/brand:-translate-x-0.5 group-hover/brand:text-slate-900 motion-reduce:transform-none motion-reduce:transition-none lg:inline-flex rtl:rotate-180 motion-safe:rtl:group-hover/brand:translate-x-0.5"
          >
            <ChevronLeftIcon className="h-4 w-4 shrink-0" />
          </span>
        ) : null}
        <BrandMark className="h-8 w-8" />
      </span>
      {!hideTitle ? (
        <span
          className="min-w-0 truncate"
          translate={isBrandTitle ? "no" : undefined}
        >
          {title}
        </span>
      ) : null}
    </Link>
  );

  const headerContent = (
    <>
      {skipLabel ? (
        <a href={`#${skipToId}`} className="skip-link">
          {skipLabel}
        </a>
      ) : null}

      <div className="mx-auto flex w-full max-w-7xl min-w-0 flex-col gap-1.5 px-3 py-2 sm:px-4 lg:flex-row lg:items-center lg:gap-1.5 lg:px-6 lg:py-2.5">
        {back ? (
          <div className="grid min-w-0 grid-cols-[2.75rem_minmax(0,1fr)_2.75rem] items-center gap-1.5 lg:contents">
            <div className="shrink-0 justify-self-start lg:hidden">{back}</div>
            <div className="flex min-w-0 justify-center lg:contents">
              {brandLink}
            </div>
            <div aria-hidden="true" className="lg:hidden" />
          </div>
        ) : (
          <div className="flex min-w-0 items-center justify-center lg:contents">
            {brandLink}
          </div>
        )}

        {navigation ? (
          <span
            aria-hidden="true"
            className="mx-1 hidden h-4 w-px shrink-0 bg-slate-200 lg:block"
          />
        ) : null}

        <div aria-hidden="true" className="h-px bg-slate-100 lg:hidden" />

        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 lg:contents">
          {navigation ? (
            <>
              <div className="min-w-0">{navigation}</div>
              <div aria-hidden="true" className="hidden lg:block lg:flex-1" />
              <div className="ms-auto flex shrink-0 flex-wrap items-center justify-end gap-1.5 lg:contents">
                <div className="flex shrink-0 items-center gap-1 lg:gap-1.5">
                  {help ? (
                    <div className="shrink-0 empty:hidden">{help}</div>
                  ) : null}
                  <div className="shrink-0">{theme}</div>
                </div>
                <div className="flex shrink-0 items-center gap-2 lg:contents">
                  <div className="shrink-0 lg:ms-1.5">{language}</div>
                  {trailingAction ? (
                    <>
                      <span
                        aria-hidden="true"
                        className="mx-2 hidden h-5 w-px shrink-0 bg-slate-200 lg:block"
                      />
                      <div className="shrink-0">{trailingAction}</div>
                    </>
                  ) : null}
                </div>
              </div>
            </>
          ) : (
            <>
              <div aria-hidden="true" className="hidden lg:block lg:flex-1" />
              <div className="flex shrink-0 items-center gap-1 lg:gap-1.5">
                {help ? (
                  <div className="shrink-0 empty:hidden">{help}</div>
                ) : null}
                <div className="shrink-0">{theme}</div>
              </div>
              <div className="flex shrink-0 items-center gap-2 lg:contents">
                <div className="shrink-0 lg:ms-1.5">{language}</div>
                {trailingAction ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="mx-2 hidden h-5 w-px shrink-0 bg-slate-200 lg:block"
                    />
                    <div className="shrink-0">{trailingAction}</div>
                  </>
                ) : null}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );

  if (sticky) {
    return <WorkspaceHeaderFrame>{headerContent}</WorkspaceHeaderFrame>;
  }

  return (
    <header className="no-print w-full border-t-[2.5px] border-t-[color:var(--action-background)] border-b border-slate-200 bg-white/95 shadow-[0_1px_3px_rgba(15,23,42,0.06)] backdrop-blur-xs">
      {headerContent}
    </header>
  );
}
