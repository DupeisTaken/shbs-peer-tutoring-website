"use client";

import { RouteErrorPanel } from "~/app/_components/route-error-panel";

export default function StudentRouteError({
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
      returnHref="/student"
      returnLabelKey="components.workspaceTitles.tutee"
      returnFallbackLabel="Tutee"
    />
  );
}
