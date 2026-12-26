"use client";

import { RouteErrorPanel } from "~/app/_components/route-error-panel";

export default function LocalizationRouteError({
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
      returnHref="/localization"
      returnLabelKey="components.workspaceTitles.translations"
      returnFallbackLabel="Translations"
    />
  );
}
