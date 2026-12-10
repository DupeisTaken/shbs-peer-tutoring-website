"use client";

import { useEffect, useRef, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import type { RecruitmentAudience } from "~/lib/recruitment";
import { programTimeZoneLabel } from "~/lib/program-time-zone-label";
import {
  publicSignupView,
  type PublicSignupTransition,
} from "~/lib/public-signup-transition";
import { SignupOpeningNotice } from "./signup-opening-notice";

const MAX_TIMEOUT_MS = 2_147_483_647;

function parseTransitionMs(value?: string | Date | null): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function hasCrossedCurrentBoundary(
  transition: PublicSignupTransition,
  anchorMs: number,
  nowMs: number,
): boolean {
  return [
    transition.current?.window.opensAt,
    transition.current?.window.closesAt,
  ].some((at) => {
    const atMs = parseTransitionMs(at);
    return atMs !== null && anchorMs < atMs && nowMs >= atMs;
  });
}

function nextSignupClockDelayMs(
  transition: PublicSignupTransition,
  anchorMs: number,
  nowMs: number,
): number | null {
  const view = publicSignupView(transition, nowMs);
  const timed =
    view.state === "currentScheduled" ||
    view.state === "planned" ||
    view.state === "scheduled" ||
    (view.state === "pendingActivation" &&
      !!view.opensAt &&
      nowMs < new Date(view.opensAt).getTime());
  if (
    timed ||
    view.state === "pendingActivation" ||
    hasCrossedCurrentBoundary(transition, anchorMs, nowMs)
  ) {
    return 1_000;
  }
  const candidates =
    view.state === "open"
      ? [transition.current?.window.closesAt]
      : [
          transition.current?.window.opensAt,
          transition.current?.window.closesAt,
          transition.next?.opensAt,
          transition.next?.closesAt,
          transition.next?.refresh?.state === "SCHEDULED"
            ? transition.next.refresh.executeAt
            : null,
        ];
  let nextMs: number | null = null;
  for (const candidate of candidates) {
    const ms = parseTransitionMs(candidate);
    if (ms !== null && ms > nowMs && (nextMs === null || ms < nextMs)) {
      nextMs = ms;
    }
  }
  if (nextMs === null) return null;
  return Math.min(Math.max(nextMs - nowMs, 1), MAX_TIMEOUT_MS);
}

/** Wall-clock errors cannot open intake; all public presentation advances from the server anchor.
 * When `transition` is provided, open forms without a live countdown sleep until the next boundary
 * instead of re-rendering every second while the visitor types. */
export function useSignupClock(
  serverNow?: string,
  transition?: PublicSignupTransition | null,
) {
  const [clock, setClock] = useState({ anchor: serverNow, elapsed: 0 });
  const anchorRef = useRef<{ anchor: string | undefined; startedAt: number }>({
    anchor: undefined,
    startedAt: 0,
  });
  const transitionRef = useRef(transition);
  useEffect(() => {
    transitionRef.current = transition;
  }, [transition]);
  const hasTransition = Boolean(transition);
  const transitionKey = transition
    ? [
        transition.current?.window.enabled ? "1" : "0",
        transition.current?.window.opensAt ?? "",
        transition.current?.window.closesAt ?? "",
        transition.next?.opensAt ?? "",
        transition.next?.closesAt ?? "",
        transition.next?.refresh?.state ?? "",
        transition.next?.refresh?.executeAt ?? "",
      ].join("|")
    : "";
  useEffect(() => {
    if (!serverNow) return;
    const anchorMs = new Date(serverNow).getTime();
    if (!Number.isFinite(anchorMs)) return;
    if (anchorRef.current.anchor !== serverNow) {
      anchorRef.current = { anchor: serverNow, startedAt: performance.now() };
    }
    if (!hasTransition) {
      const timer = setInterval(
        () =>
          setClock({
            anchor: serverNow,
            elapsed: Math.max(0, performance.now() - anchorRef.current.startedAt),
          }),
        1_000,
      );
      return () => clearInterval(timer);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const currentTransition = transitionRef.current;
      if (!currentTransition) return;
      const elapsed = Math.max(
        0,
        performance.now() - anchorRef.current.startedAt,
      );
      const delay = nextSignupClockDelayMs(
        currentTransition,
        anchorMs,
        anchorMs + elapsed,
      );
      if (delay === null) return;
      timer = setTimeout(() => {
        const nextElapsed = Math.max(
          0,
          performance.now() - anchorRef.current.startedAt,
        );
        setClock({ anchor: serverNow, elapsed: nextElapsed });
        schedule();
      }, delay);
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [serverNow, hasTransition, transitionKey]);
  return serverNow
    ? new Date(serverNow).getTime() +
        (clock.anchor === serverNow ? clock.elapsed : 0)
    : 0;
}

export function SignupTransitionNotice({
  data,
  now,
  refresh,
  verified = true,
  audience = "tutee",
}: {
  data: PublicSignupTransition;
  now: number;
  refresh: () => void;
  verified?: boolean;
  audience?: RecruitmentAudience;
}) {
  const format = useFormatter();
  const locale = useLocale();
  const t = useTranslations("signupTransition");
  const banner = useTranslations("signupBanner");
  const currentText = useTranslations("public.signup");
  const view = publicSignupView(data, now);
  const anchor = new Date(data.serverNow).getTime();
  const crossedCurrentBoundary = [
    data.current?.window.opensAt,
    data.current?.window.closesAt,
  ].some(
    (at) =>
      !!at && anchor < new Date(at).getTime() && now >= new Date(at).getTime(),
  );
  const lastRead = useRef<number | null>(null);
  useEffect(() => {
    // The cached future projection can hand off immediately at closure. Re-read at
    // activation boundaries; a zero timer is never evidence that activation succeeded.
    if (
      !verified ||
      (view.state !== "pendingActivation" && !crossedCurrentBoundary)
    ) {
      lastRead.current = null;
      return;
    }
    if (lastRead.current === null || now - lastRead.current >= 5_000) {
      lastRead.current = now;
      refresh();
    }
  }, [now, view.state, refresh, verified, crossedCurrentBoundary]);
  if (!verified)
    return (
      <p
        className="mb-6 rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-slate-700"
        role="status"
      >
        {t("unverified")}
      </p>
    );
  const timed =
    view.state === "currentScheduled" ||
    view.state === "planned" ||
    view.state === "scheduled" ||
    (view.state === "pendingActivation" &&
      !!view.opensAt &&
      now < new Date(view.opensAt).getTime());
  return (
    <div className="mb-6 space-y-4">
      {data.current && !view.next && !timed && (
        <p>
          <span className="badge-slate">
            {currentText(data.current.kind, { period: data.current.label })}
          </span>
        </p>
      )}
      {timed && view.opensAt && view.label ? (
        <SignupOpeningNotice
          audience={audience}
          periodLabel={view.label}
          currentPeriodLabel={view.next ? data.current?.label : undefined}
          opensAt={view.opensAt}
          previewUrl={view.previewUrl}
          serverNow={data.serverNow}
          sharedNowMs={now}
          programTimeZone={data.timeZone}
          onRefresh={refresh}
          openingKind={
            view.next
              ? view.state === "pendingActivation"
                ? "pending"
                : view.state === "planned"
                  ? "planned"
                  : "scheduled"
              : "current"
          }
        />
      ) : view.next && view.label ? (
        <section className="card space-y-2 p-5 sm:p-6" aria-live="polite">
          <h2 className="section-title">
            {t(audience === "tutor" ? "tutorTitle" : "nextTitle", {
              period: view.label,
            })}
          </h2>
          {data.current && (
            <p className="text-sm text-slate-600">
              {banner(
                audience === "tutor" ? "tutorCurrentClosed" : "currentClosed",
                { period: data.current.label },
              )}
            </p>
          )}
          <p className="text-sm leading-6 text-slate-700">{t(view.state)}</p>
          {/* Saved configuration is useful even when activation needs review. Only
              timed states above receive a countdown or an opening promise. */}
          {view.opensAt && (
            <div className="space-y-1 border-t border-slate-100 pt-3">
              <p className="text-xs text-slate-600">{t("configuredOpening")}</p>
              <p className="font-medium text-slate-900">
                <time dateTime={view.opensAt}>
                  {format.dateTime(new Date(view.opensAt), {
                    dateStyle: "long",
                    timeStyle: "short",
                    timeZone: data.timeZone,
                  })}
                </time>
              </p>
              <p className="text-xs leading-5 break-words text-slate-600">
                {programTimeZoneLabel(
                  data.timeZone,
                  new Date(view.opensAt),
                  locale,
                )}
              </p>
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
