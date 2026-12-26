"use client";

import { RouteErrorPanel } from "~/app/_components/route-error-panel";

export default function TutorRouteError({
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
      returnHref="/dashboard"
      returnLabelKey="components.workspaceTitles.tutor"
      returnFallbackLabel="Tutor"
      wrapInMain
    />
  );
}
