"use client";

import { SaveNotifications } from "~/app/_components/save-notifications";
import { useNotificationStack } from "~/app/_components/ui/top-toast";

/**
 * Mounts `<SaveNotifications />` inside `AdminLayout`'s `<MergedIntlProvider>` so
 * admin-only toast namespaces are not serialized into non-admin HTML, while still
 * portaling its cards into the root `<NotificationViewport>`'s single stable
 * `[data-toast-stack]` element across document and modal `<dialog>` host moves.
 * Keeping `<SaveNotifications />` stably mounted preserves active errors across
 * viewport mount, replacement, and inline fallback transitions.
 */
export function AdminSaveNotificationsPortal() {
  const stack = useNotificationStack();
  return <SaveNotifications portalTarget={stack} />;
}
