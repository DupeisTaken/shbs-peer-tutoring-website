"use client";

import dynamic from "next/dynamic";
import { BellIcon } from "~/app/_components/icons";
import { OptionalChunkBoundary } from "./optional-chunk-boundary";

const DynamicNotificationBell = dynamic(
  () => import("./notification-bell-with-trpc").then((m) => m.NotificationBellWithTRPC),
  {
    ssr: false,
    loading: () => (
      <span
        aria-hidden="true"
        className="flex h-9 w-9 items-center justify-center rounded-full border border-slate-200/90 bg-slate-100/80 text-slate-700 lg:h-8 lg:w-8"
      >
        <BellIcon className="h-4 w-4" />
      </span>
    ),
  },
);

/**
 * Lazy-loaded bell wrapper for `WorkspaceHeader`. Keeps `NotificationBell` (and its
 * tRPC/React Query dependency graph) out of public route initial JS bundles while
 * preserving identical rendered geometry during hydration.
 */
export function LazyNotificationBell({
  settingsHref,
  identity,
}: {
  settingsHref?: string;
  identity?: string;
}) {
  return (
    <OptionalChunkBoundary>
      <DynamicNotificationBell settingsHref={settingsHref} identity={identity} />
    </OptionalChunkBoundary>
  );
}
