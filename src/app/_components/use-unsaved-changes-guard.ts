"use client";

import { useEffect } from "react";

let dirtyGuardCount = 0;
let listenerAttached = false;
const activeSuppressions = new Set<symbol>();

function handleBeforeUnload(event: BeforeUnloadEvent) {
  if (activeSuppressions.size > 0 || dirtyGuardCount <= 0) return;
  event.preventDefault();
  if (
    typeof BeforeUnloadEvent !== "undefined" &&
    event instanceof BeforeUnloadEvent
  ) {
    event.returnValue = "";
  }
}

function syncBeforeUnloadListener() {
  if (typeof window === "undefined") return;
  const shouldListen = dirtyGuardCount > 0 && activeSuppressions.size === 0;
  if (shouldListen && !listenerAttached) {
    window.addEventListener("beforeunload", handleBeforeUnload);
    listenerAttached = true;
  } else if (!shouldListen && listenerAttached) {
    window.removeEventListener("beforeunload", handleBeforeUnload);
    listenerAttached = false;
  }
}

/** Returns true while browser unsaved-changes prompts are suppressed (e.g. during identity discard). */
export function isUnsavedChangesPromptSuppressed(): boolean {
  return activeSuppressions.size > 0;
}

/**
 * Synchronously suppresses `beforeunload` unsaved-changes prompts so an
 * authoritative identity discard / forced reload is never blocked by a stale
 * browser confirmation dialog. Returns a release handle scoped to that
 * invalidated identity lifetime (omitted before full page reload, released on
 * provider unmount/switch or test cleanup).
 */
export function suppressUnsavedChangesPrompts(): () => void {
  const token = Symbol("unsaved-changes-suppressed");
  activeSuppressions.add(token);
  syncBeforeUnloadListener();
  return () => {
    if (activeSuppressions.delete(token)) {
      syncBeforeUnloadListener();
    }
  };
}

/** Test utility to clear any active unsaved-changes prompt suppressions. */
export function resetUnsavedChangesPromptSuppression(): void {
  activeSuppressions.clear();
  syncBeforeUnloadListener();
}

/**
 * Registers a browser `beforeunload` guard while `dirty` is true without
 * storing any draft data. Automatically yields when
 * `suppressUnsavedChangesPrompts()` is active (such as on identity discard).
 */
export function useUnsavedChangesGuard(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    dirtyGuardCount += 1;
    syncBeforeUnloadListener();
    return () => {
      dirtyGuardCount = Math.max(0, dirtyGuardCount - 1);
      syncBeforeUnloadListener();
    };
  }, [dirty]);
}
