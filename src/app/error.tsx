"use client";

import { Component, useEffect, type ReactNode } from "react";
import Link from "next/link";
import * as nextIntl from "next-intl";

import { PublicHeader } from "~/app/_components/public-header";
import { Button } from "~/app/_components/ui/button";
import { FormActions, StatePanel } from "~/app/_components/ui/patterns";

const FALLBACK_COPY = {
  skipToContent: "Skip to main content",
  errorTitle: "Could Not Load Page",
  errorBody: "We could not load this page. Try again or return to the home page.",
  retry: "Try again",
  home: "Home",
} as const;

function sanitizeDigest(digest: unknown): string | null {
  if (typeof digest !== "string") return null;
  const trimmed = digest.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 64);
}

/** Guard against missing or broken next-intl provider inside an error boundary. */
function useSafeRouteErrorCopy() {
  try {
    const t = nextIntl.useTranslations();
    const read = (key: string, fallback: string) => {
      try {
        if (typeof t.has === "function" && !t.has(key)) return fallback;
        const value = t(key);
        return value && value !== key ? value : fallback;
      } catch {
        return fallback;
      }
    };
    return {
      skipToContent: read("common.skipToContent", FALLBACK_COPY.skipToContent),
      errorTitle: read("pageRecovery.errorTitle", FALLBACK_COPY.errorTitle),
      errorBody: read("pageRecovery.errorBody", FALLBACK_COPY.errorBody),
      retry: read("uiPatterns.retry", FALLBACK_COPY.retry),
      home: read("workflows.home", FALLBACK_COPY.home),
    };
  } catch {
    return FALLBACK_COPY;
  }
}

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
  const digest = sanitizeDigest(error?.digest);

  useEffect(() => {
    if (digest) {
      console.error("[RouteError]", { digest });
    }
  }, [digest]);

  const minimalHeader = (
    <header className="no-print w-full border-t-[2.5px] border-t-[color:var(--action-background)] border-b border-slate-200 bg-white/95">
      <div className="mx-auto flex w-full max-w-7xl items-center px-4 py-3 lg:px-6">
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- fallback header when providers/router fail inside error boundary */}
        <a
          href="/"
          className="text-lg font-bold tracking-tight text-slate-900 hover:underline"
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
      <main
        id="main-content"
        className="mx-auto max-w-lg px-4 pt-10 pb-12 sm:px-6"
      >
        <StatePanel kind="error" as="h1" title={copy.errorTitle}>
          <p>{copy.errorBody}</p>
          {digest && (
            <p className="mt-2 font-mono text-xs text-slate-500">
              {digest}
            </p>
          )}
          <FormActions>
            <Button variant="primary" onClick={() => reset()}>
              {copy.retry}
            </Button>
            <Link href="/" className="btn-secondary control-standard">
              {copy.home}
            </Link>
          </FormActions>
        </StatePanel>
      </main>
    </div>
  );
}
