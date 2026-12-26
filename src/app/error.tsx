"use client";

import { Component, type ReactNode } from "react";

import { PublicHeader } from "~/app/_components/public-header";
import {
  RouteErrorPanel,
  useSafeRouteErrorCopy,
} from "~/app/_components/route-error-panel";

/** Isolate header rendering so broken Branding/tRPC/intl providers cannot crash the error boundary. */
class ErrorHeaderBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** Branded, localized route-level error boundary with explicit retry and safe home navigation. */
export default function RouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const copy = useSafeRouteErrorCopy();

  const minimalHeader = (
    <header className="no-print w-full border-t-[2.5px] border-t-[color:var(--action-background)] border-b border-slate-200 bg-white/95">
      <div className="mx-auto flex w-full max-w-7xl items-center px-4 py-2 lg:px-6 lg:py-3">
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- fallback header when providers/router fail inside error boundary */}
        <a
          href="/"
          className="focus-visible:ring-accent-500 inline-flex min-h-11 items-center rounded-md px-1 text-lg font-bold tracking-tight text-slate-900 hover:underline focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-8"
        >
          {copy.home}
        </a>
      </div>
    </header>
  );

  return (
    <div className="min-h-screen">
      <ErrorHeaderBoundary fallback={minimalHeader}>
        <PublicHeader
          showBack
          sticky={false}
          skipLabel={copy.skipToContent}
        />
      </ErrorHeaderBoundary>
      <RouteErrorPanel error={error} reset={reset} wrapInMain />
    </div>
  );
}
