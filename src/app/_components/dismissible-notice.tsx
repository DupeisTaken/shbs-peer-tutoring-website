"use client";

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

const Identity = createContext<string | null>(null);
export const AdminPreferenceIdentity = Identity.Provider;
const changed = "admin-notice-preference";
function subscribe(callback: () => void) {
  window.addEventListener("storage", callback);
  window.addEventListener(changed, callback);
  return () => {
    window.removeEventListener("storage", callback);
    window.removeEventListener(changed, callback);
  };
}

/** Browser preferences are namespaced to the authenticated account, never a shared device. */
export function DismissibleNotice({
  noticeId,
  title,
  helpLabel,
  dismissLabel,
  children,
}: {
  noticeId: string;
  title: string;
  helpLabel: string;
  dismissLabel: string;
  children: React.ReactNode;
}) {
  const userId = useContext(Identity);
  const titleId = useId();
  const key = userId ? `shbs:notice:${userId}:${noticeId}` : null;
  const [fallback, setFallback] = useState<{
    key: string | null;
    hidden: boolean;
  } | null>(null);
  const stored = useSyncExternalStore(
    subscribe,
    () => {
      try {
        return key ? localStorage.getItem(key) === "dismissed" : false;
      } catch {
        return false;
      }
    },
    () => false,
  );
  const dismissed = fallback?.key === key ? fallback.hidden : stored;
  const reopenRef = useRef<HTMLButtonElement>(null);
  const dismissRef = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<"reopen" | "dismiss" | null>(null);
  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    pendingFocusRef.current = null;
    if (target === "reopen" && dismissed) {
      reopenRef.current?.focus();
    } else if (target === "dismiss" && !dismissed) {
      dismissRef.current?.focus();
    }
  }, [dismissed]);
  const update = (hide: boolean) => {
    pendingFocusRef.current = hide ? "reopen" : "dismiss";
    try {
      if (key) {
        if (hide) localStorage.setItem(key, "dismissed");
        else localStorage.removeItem(key);
        // A prior quota failure must not override a later successful reopen.
        setFallback(null);
      } else {
        setFallback({ key, hidden: hide });
      }
    } catch {
      setFallback({ key, hidden: hide });
    }
    window.dispatchEvent(new Event(changed));
  };
  return dismissed ? (
    <button
      ref={reopenRef}
      type="button"
      className="link text-sm"
      onClick={() => update(false)}
    >
      {helpLabel}
    </button>
  ) : (
    <aside
      aria-labelledby={titleId}
      className="rounded-lg border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-950"
    >
      <div className="flex items-center justify-between gap-4">
        <p id={titleId} className="font-semibold">
          {title}
        </p>
        <button
          ref={dismissRef}
          type="button"
          className="btn-ghost btn-sm"
          aria-label={dismissLabel}
          onClick={() => update(true)}
        >
          ×
        </button>
      </div>
      {children}
    </aside>
  );
}
