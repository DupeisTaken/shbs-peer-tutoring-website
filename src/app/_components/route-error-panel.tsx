"use client";

import { useEffect } from "react";
import Link from "next/link";
import * as nextIntl from "next-intl";

import { Button } from "~/app/_components/ui/button";
import { FormActions, StatePanel } from "~/app/_components/ui/patterns";

const FALLBACK_COPY = {
  skipToContent: "Skip to main content",
  errorTitle: "Could Not Load Page",
  errorBody: "We could not load this page. Try again or return to the home page.",
  retry: "Try again",
  home: "Home",
} as const;

export function sanitizeDigest(digest: unknown): string | null {
  if (typeof digest !== "string") return null;
  const trimmed = digest.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 64);
}

/** Guard against missing or broken next-intl provider inside an error boundary. */
export function useSafeRouteErrorCopy(extra?: {
  returnLabelKey?: string;
  returnFallbackLabel?: string;
}) {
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
      returnLabel: extra?.returnLabelKey
        ? read(extra.returnLabelKey, extra.returnFallbackLabel ?? FALLBACK_COPY.home)
        : extra?.returnFallbackLabel,
    };
  } catch {
    return {
      ...FALLBACK_COPY,
      returnLabel: extra?.returnFallbackLabel,
    };
  }
}

/**
 * Shared localized route-error panel for workspace error boundaries.
 * Never leaks raw exception messages; exposes only a sanitized digest, Retry (`reset`),
 * an optional contextual workspace return link, and a safe `/` fallback.
 * Set `wrapInMain` ONLY when the enclosing layout does not already render `<main>`.
 */
export function RouteErrorPanel({
  error,
  reset,
  returnHref,
  returnLabelKey,
  returnFallbackLabel,
  wrapInMain = false,
  logTag = "[RouteError]",
}: {
  error: Error & { digest?: string };
  reset: () => void;
  returnHref?: string;
  returnLabelKey?: string;
  returnFallbackLabel?: string;
  wrapInMain?: boolean;
  logTag?: string;
}) {
  const copy = useSafeRouteErrorCopy({
    returnLabelKey,
    returnFallbackLabel,
  });
  const digest = sanitizeDigest(error?.digest);

  useEffect(() => {
    if (digest) {
      console.error(logTag, { digest });
    }
  }, [digest, logTag]);

  const showWorkspaceReturn = Boolean(returnHref && returnHref !== "/");

  const panel = (
    <StatePanel kind="error" as="h1" title={copy.errorTitle}>
      <p>{copy.errorBody}</p>
      {digest && (
        <p className="mt-2 font-mono text-xs text-slate-500">{digest}</p>
      )}
      <FormActions>
        <Button variant="primary" onClick={() => reset()}>
          {copy.retry}
        </Button>
        {showWorkspaceReturn && returnHref && (
          <Link href={returnHref} className="btn-secondary control-standard">
            {copy.returnLabel ?? copy.home}
          </Link>
        )}
        <Link
          href="/"
          className={
            showWorkspaceReturn
              ? "link inline-flex min-h-11 items-center px-2 text-sm lg:min-h-8"
              : "btn-secondary control-standard"
          }
        >
          {copy.home}
        </Link>
      </FormActions>
    </StatePanel>
  );

  if (wrapInMain) {
    return (
      <main
        id="main-content"
        tabIndex={-1}
        className="focus-visible:outline-accent-500 mx-auto max-w-lg px-4 pt-10 pb-12 focus-visible:outline-2 focus-visible:-outline-offset-2 sm:px-6"
      >
        {panel}
      </main>
    );
  }

  return <div className="mx-auto max-w-lg py-8">{panel}</div>;
}
