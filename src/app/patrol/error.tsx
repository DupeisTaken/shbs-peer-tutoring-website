"use client";

import { RouteErrorPanel } from "~/app/_components/route-error-panel";

export default function PatrolRouteError({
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
      returnHref="/patrol"
      returnLabelKey="components.workspaceTitles.patrol"
      returnFallbackLabel="Crew"
    />
  );
}
