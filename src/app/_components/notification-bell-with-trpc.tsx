"use client";

import { useContext } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { TRPCReactProvider } from "~/trpc/react";
import { NotificationBell } from "./notification-bell";

/**
 * Renders `NotificationBell` reusing the enclosing workspace's `TRPCReactProvider`
 * when present, or mounting one lazily on pure-public routes (`/`, `/about`,
 * `/privacy`, `/p/[slug]`, `/help`) when viewed by a signed-in user.
 */
export function NotificationBellWithTRPC({
  settingsHref,
  identity,
}: {
  settingsHref?: string;
  identity?: string;
}) {
  const existingQueryClient = useContext(QueryClientContext);
  if (existingQueryClient) {
    return <NotificationBell settingsHref={settingsHref} />;
  }
  return (
    <TRPCReactProvider identity={identity ?? "signed-in"}>
      <NotificationBell settingsHref={settingsHref} />
    </TRPCReactProvider>
  );
}
