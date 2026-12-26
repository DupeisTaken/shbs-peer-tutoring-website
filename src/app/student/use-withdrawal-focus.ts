"use client";

import { useEffect, useRef } from "react";

export type WithdrawalFocusIntent = {
  id: string;
  origin: HTMLElement;
  scope?: Element | null;
  ready: boolean;
  moved: boolean;
};

export function useWithdrawalFocus({
  busy,
  hasActiveAction,
  concealed,
  readBlocked,
  hasUnconfirmed,
  hasRecovery,
  focusFallback,
}: {
  busy: boolean;
  hasActiveAction: boolean;
  concealed: boolean;
  readBlocked: boolean;
  hasUnconfirmed: (id: string) => boolean;
  hasRecovery: (id: string) => boolean;
  focusFallback: (id: string) => HTMLElement | null;
}) {
  const withdrawalFocus = useRef<WithdrawalFocusIntent | null>(null);
  const withdrawalTargets = useRef(new Map<string, HTMLElement>());

  const registerWithdrawalTarget =
    (key: string) => (node: HTMLElement | null) => {
      if (node) withdrawalTargets.current.set(key, node);
      else withdrawalTargets.current.delete(key);
    };

  const beginWithdrawalFocus = (
    id: string,
    origin?: HTMLElement,
    scope?: Element | null,
  ) => {
    if (!origin || origin === document.body) return null;
    const intent: WithdrawalFocusIntent = {
      id,
      origin,
      scope,
      ready: false,
      moved: false,
    };
    withdrawalFocus.current = intent;
    return intent;
  };

  useEffect(() => {
    const moved = (event: FocusEvent) => {
      const intent = withdrawalFocus.current;
      const target = event.target;
      if (
        intent &&
        target instanceof HTMLElement &&
        target.isConnected &&
        target !== document.body &&
        target !== intent.origin &&
        !intent.scope?.contains(target)
      )
        intent.moved = true;
    };
    document.addEventListener("focusin", moved);
    return () => document.removeEventListener("focusin", moved);
  }, []);

  useEffect(() => {
    const intent = withdrawalFocus.current;
    if (!intent?.ready || busy) return;
    if (
      hasActiveAction ||
      concealed ||
      (hasUnconfirmed(intent.id) && readBlocked)
    ) {
      withdrawalFocus.current = null;
      return;
    }
    // TimedActionDialog releases native modality in passive cleanup. Wait until
    // that finishes; a usable opener or a deliberate move elsewhere keeps focus.
    const frame = requestAnimationFrame(() => {
      if (withdrawalFocus.current !== intent) return;
      withdrawalFocus.current = null;
      const active = document.activeElement;
      if (
        intent.moved ||
        (active?.isConnected &&
          active !== document.body &&
          active !== intent.origin &&
          !intent.scope?.contains(active))
      )
        return;
      const target = hasUnconfirmed(intent.id)
        ? withdrawalTargets.current.get(`check:${intent.id}`)
        : hasRecovery(intent.id)
          ? withdrawalTargets.current.get(`retry:${intent.id}`)
          : (withdrawalTargets.current
              .get(`request:${intent.id}`)
              ?.querySelector<HTMLElement>("[data-withdrawal-status]") ??
            withdrawalTargets.current
              .get(`request:${intent.id}`)
              ?.querySelector<HTMLElement>("h3") ??
            focusFallback(intent.id));
      if (
        !target?.isConnected ||
        target.matches(':disabled, [aria-disabled="true"]') ||
        target.closest("[hidden], [inert], dialog:not([open])")
      )
        return;
      target.focus();
    });
    return () => cancelAnimationFrame(frame);
  });

  return {
    registerWithdrawalTarget,
    beginWithdrawalFocus,
  };
}
