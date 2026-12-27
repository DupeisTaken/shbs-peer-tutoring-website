"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations, useLocale, useTimeZone } from "next-intl";
import { recruitmentStatus, type RecruitmentWindow } from "~/lib/recruitment";
import { formatLocaleList } from "~/lib/locale-collator";
import { Markdown } from "~/app/_components/markdown";

const MAX_TIMEOUT_MS = 2_147_483_647;

function parseBoundaryMs(value?: string | Date | null): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Advance from server time at open/close boundaries only — zero per-second re-renders while open. */
export function useRecruitmentStatus(
  window?: RecruitmentWindow & { serverNow: string },
) {
  const serverNow = window?.serverNow;
  const enabled = window?.enabled;
  const opensAtMs = parseBoundaryMs(window?.opensAt);
  const closesAtMs = parseBoundaryMs(window?.closesAt);
  const [clock, setClock] = useState({ anchor: serverNow, elapsed: 0 });
  const anchorRef = useRef<{ anchor: string | undefined; startedAt: number }>({
    anchor: undefined,
    startedAt: 0,
  });
  useEffect(() => {
    if (!serverNow || !enabled) return;
    const serverAnchorMs = new Date(serverNow).getTime();
    if (!Number.isFinite(serverAnchorMs)) return;
    if (anchorRef.current.anchor !== serverNow) {
      anchorRef.current = { anchor: serverNow, startedAt: performance.now() };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const elapsed = Math.max(0, performance.now() - anchorRef.current.startedAt);
      const nowMs = serverAnchorMs + elapsed;
      if (closesAtMs !== null && nowMs >= closesAtMs) return;
      const nextMs =
        opensAtMs !== null && nowMs < opensAtMs
          ? opensAtMs
          : closesAtMs !== null && nowMs < closesAtMs
            ? closesAtMs
            : null;
      if (nextMs === null) return;
      const delay = Math.min(Math.max(nextMs - nowMs, 1), MAX_TIMEOUT_MS);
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
  }, [serverNow, enabled, opensAtMs, closesAtMs]);
  return window
    ? recruitmentStatus(
        window,
        new Date(window.serverNow).getTime() +
          (clock.anchor === window.serverNow ? clock.elapsed : 0),
      )
    : "open";
}

/** Readable status and published policy remain outside the disabled response fields. */
export function RecruitmentNotice({
  status,
  missing,
  window,
  policy,
}: {
  status: ReturnType<typeof recruitmentStatus>;
  missing: string[];
  window?: RecruitmentWindow;
  policy?: { title: string; body: string } | null;
}) {
  const t = useTranslations("recruitment");
  const commonT = useTranslations("common");
  const locale = useLocale();
  const timeZone = useTimeZone();
  const dateFormat = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  });
  return (
    <section className="mb-6 space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-5">
      <div role="status">
        <h2 className="text-lg font-semibold text-slate-900">{t("preview")}</h2>
        <p className="mt-1 text-sm text-slate-700">
          {t(status === "open" ? "setup" : status)}
        </p>
        <p className="mt-2 text-sm text-slate-700">{t("readOnly")}</p>
        {missing.length > 0 && (
          <p className="mt-2 text-sm text-slate-700">
            {t("missing", {
              items: formatLocaleList(
                missing.map((key) => t(key)),
                locale,
              ),
            })}
          </p>
        )}
      </div>
      {(["opensAt", "closesAt"] as const).map((key) =>
        window?.[key] ? (
          <p key={key} className="text-sm text-slate-700">
            {t(key === "opensAt" ? "opens" : "closes")}:{" "}
            {dateFormat.format(new Date(window[key]))} ({timeZone})
          </p>
        ) : null,
      )}
      {window?.previewUrl && (
        <a
          className="link inline-flex min-h-11 items-center break-words"
          href={window.previewUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("sheet")}
          <span className="sr-only"> ({commonT("opensInNewTab")})</span>
        </a>
      )}
      {policy && (
        <details className="rounded-lg border border-slate-200 bg-white p-3">
          <summary className="min-h-11 cursor-pointer py-2 font-medium">
            {policy.title}
          </summary>
          <Markdown>{policy.body}</Markdown>
        </details>
      )}
    </section>
  );
}
