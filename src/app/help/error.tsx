"use client";

import { RouteErrorPanel } from "~/app/_components/route-error-panel";

export default function HelpRouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <RouteErrorPanel
      error={error}
      reset={reset}
      returnHref="/help"
      returnLabelKey="helpNav.title"
      returnFallbackLabel="Help Center"
      wrapInMain
    />
  );
}
