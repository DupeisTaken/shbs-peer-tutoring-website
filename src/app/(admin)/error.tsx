"use client";

import { RouteErrorPanel } from "~/app/_components/route-error-panel";

export default function AdminRouteError({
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
      returnHref="/admin"
      returnLabelKey="components.workspaceTitles.management"
      returnFallbackLabel="Management"
    />
  );
}
