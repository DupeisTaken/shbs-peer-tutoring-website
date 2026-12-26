import Link from "next/link";
import type { ReactNode } from "react";
import { PublicHeader } from "./public-header";

/** Public forms and personal history share one in-flow responsive public header.
 * Includes a compact `<` back button (returning to the previous page or `backHref`, default `/`)
 * beside the PT logo link. */
export function PublicPageNavigation({
  backLabel,
  backHref = "/",
  showBack = true,
  skipLabel,
  headerTitle,
}: {
  backLabel?: string;
  backHref?: string;
  showBack?: boolean;
  skipLabel?: string;
  /** Optional header wordmark beside the PT logo (defaults to configured APP_TITLE). */
  headerTitle?: string;
}) {
  return (
    <PublicHeader
      href={backHref}
      title={headerTitle}
      linkTitle={backLabel}
      showBack={showBack}
      backHref={backHref}
      sticky={false}
      skipLabel={skipLabel}
      defaultSkipLabel
    />
  );
}

/** Shared server-rendered frame. Keep navigation in flow so enlarged text and
 * mobile keyboards never leave the language control overlapping a form. */
export function PublicFormPage({
  title,
  description,
  backLabel,
  backHref,
  showBack = true,
  headerTitle,
  header,
  skipLabel,
  children,
  footer,
  notice,
  wide = false,
}: {
  title: string;
  description?: ReactNode;
  backLabel?: string;
  /** The owning form selects its return route on the brand logo and back-button fallback; ordinary public forms return home. */
  backHref?: string;
  /** Show the compact `<` back control in the public banner (default true; disable on mandatory gate screens). */
  showBack?: boolean;
  /** Optional header wordmark beside the PT logo when using the public header. */
  headerTitle?: string;
  /** Optional signed-in WorkspaceHeader replacement when an authenticated user visits a shared form. */
  header?: ReactNode;
  skipLabel?: string;
  children: ReactNode;
  footer?: ReactNode;
  notice?: ReactNode;
  wide?: boolean;
}) {
  return (
    <div className="min-h-screen">
      {header ?? (
        <PublicPageNavigation
          backLabel={backLabel}
          backHref={backHref}
          showBack={showBack}
          headerTitle={headerTitle}
          skipLabel={skipLabel}
        />
      )}
      <main
        id="main-content"
        tabIndex={-1}
        className={`public-form focus-visible:outline-accent-500 mx-auto w-full px-4 pt-6 pb-12 focus-visible:outline-2 focus-visible:-outline-offset-2 sm:px-6 sm:pt-10 ${wide ? "max-w-3xl" : "max-w-lg"}`}
      >
        <header className="mb-7 text-center">
          <div
            aria-hidden="true"
            className="bg-accent-500 mx-auto mb-5 h-1 w-10 rounded-full"
          />
          <h1 className="text-3xl font-bold tracking-tight text-slate-900">
            {title}
          </h1>
          {description && (
            <div className="mt-3 text-sm leading-6 text-balance text-slate-600">
              {description}
            </div>
          )}
        </header>
        {notice && <div className="mb-5">{notice}</div>}
        {children}
        {footer && (
          <div className="public-form-footer mt-6 text-center text-sm">
            {footer}
          </div>
        )}
      </main>
    </div>
  );
}

export function PublicFormCard({ children }: { children: ReactNode }) {
  return (
    <div className="public-form-card card space-y-4 p-6 text-left sm:p-8">
      {children}
    </div>
  );
}

/** Put descriptions on their own lines: inline-flex links otherwise fragment
 * translated sentences into uneven rows when touch-target sizing takes effect. */
export function PublicFormRoute({
  href,
  label,
  children,
}: {
  href: string;
  label: string;
  children?: ReactNode;
}) {
  return (
    <div>
      <Link href={href} className="public-form-link text-sm">
        {label}
      </Link>
      {children && (
        <p className="mx-auto max-w-sm text-sm leading-6 text-balance text-slate-600">
          {children}
        </p>
      )}
    </div>
  );
}
