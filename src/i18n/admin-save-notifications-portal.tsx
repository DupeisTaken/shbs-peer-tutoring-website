"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { SaveNotifications } from "~/app/_components/save-notifications";

/**
 * Mounts `<SaveNotifications />` inside `AdminLayout`'s `<MergedIntlProvider>` so
 * admin-only toast namespaces are not serialized into non-admin HTML, while still
 * portaling its cards into the root `<NotificationViewport>`'s `[data-toast-stack]`.
 */
export function AdminSaveNotificationsPortal() {
  const [target, setTarget] = useState<Element | null>(null);

  useEffect(() => {
    const resolveTarget = () =>
      setTarget(document.querySelector("[data-toast-stack]"));
    resolveTarget();
    const observer = new MutationObserver(resolveTarget);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  if (!target) return <SaveNotifications />;
  return createPortal(<SaveNotifications />, target);
}
