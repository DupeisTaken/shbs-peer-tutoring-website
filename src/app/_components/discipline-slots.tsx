"use client";

import { useTranslations } from "next-intl";

/**
 * Six-slot discipline meter: a red card fills 3 slots, a yellow fills 1 (so 3 yellow = 1 red, and
 * a full 6 = 2 reds = removal). Only VALID cards count. Shared by the admin discipline page and the
 * tutor attendance form / punishment history — the meter shows the *standing*, never the reasons.
 */
export function DisciplineSlots({
  validRed,
  validYellow,
  size = "md",
}: {
  validRed: number;
  validYellow: number;
  size?: "sm" | "md";
}) {
  const t = useTranslations("disciplineIndicators");
  const safeRed = Math.max(0, validRed);
  const safeYellow = Math.max(0, validYellow);
  const filled = Math.min(6, safeRed * 3 + safeYellow);

  let red = safeRed * 3;
  let yellow = safeYellow;
  const slots = Array.from({ length: 6 }, () => {
    if (red > 0) {
      red--;
      return "red" as const;
    }
    if (yellow > 0) {
      yellow--;
      return "yellow" as const;
    }
    return "empty" as const;
  });
  const box = size === "sm" ? "h-3 w-3" : "h-4 w-4";
  const dot = size === "sm" ? "h-1 w-1" : "h-1.5 w-1.5";
  const summary = t("standingSummary", {
    red: safeRed,
    yellow: safeYellow,
    filled,
    total: 6,
  });

  return (
    <span
      role="img"
      aria-label={summary}
      className="inline-flex items-center gap-1 align-middle"
    >
      {slots.map((s, i) => (
        <span
          key={i}
          aria-hidden="true"
          data-slot-state={s}
          className={`${box} inline-flex items-center justify-center rounded-sm border ${
            s === "red"
              ? "border-red-600 bg-red-500 forced-colors:border-2 forced-colors:border-[CanvasText] forced-colors:bg-[CanvasText]"
              : s === "yellow"
                ? "border-amber-500 bg-amber-400 forced-colors:border-2 forced-colors:border-[Highlight] forced-colors:bg-[Canvas]"
                : "border-slate-200 bg-slate-100 forced-colors:border forced-colors:border-dashed forced-colors:border-[GrayText] forced-colors:bg-[Canvas]"
          }`}
        >
          {s === "yellow" ? (
            <span
              className={`hidden rounded-full forced-colors:block forced-colors:bg-[Highlight] ${dot}`}
            />
          ) : null}
        </span>
      ))}
    </span>
  );
}

/** Localized red/yellow card indicator with decorative emoji hidden from assistive tech. */
export function DisciplineCardIndicator({
  color,
  srOnlyLabel = false,
}: {
  color: "YELLOW" | "RED";
  srOnlyLabel?: boolean;
}) {
  const t = useTranslations("disciplineIndicators");
  const label = color === "RED" ? t("redCard") : t("yellowCard");
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap">
      <span aria-hidden="true">{color === "RED" ? "🟥" : "🟨"}</span>
      <span className={srOnlyLabel ? "sr-only" : undefined}>{label}</span>
    </span>
  );
}

/** Compact red/yellow card counts for dense roster cells, backed by a localized accessible summary. */
export function DisciplineCardCounts({
  red,
  yellow,
}: {
  red: number;
  yellow: number;
}) {
  const t = useTranslations("disciplineIndicators");
  const label = t("cardCounts", { red, yellow });
  return (
    <span className="inline-flex items-center gap-1.5" title={label}>
      <span className="sr-only">{label}</span>
      <span aria-hidden="true" className="tabular-nums">
        {red}🟥
      </span>
      <span aria-hidden="true" className="tabular-nums">
        {yellow}🟨
      </span>
    </span>
  );
}
