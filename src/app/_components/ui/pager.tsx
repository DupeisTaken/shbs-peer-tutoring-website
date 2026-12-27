"use client";

import { useTranslations } from "next-intl";
import { Button } from "./button";

export function Pager({
  page,
  setPage,
  more,
  label,
  disabled = false,
}: {
  page: number;
  setPage: (p: number) => void;
  more: boolean;
  label?: string;
  disabled?: boolean;
}) {
  const t = useTranslations("workflows");
  const safePage = Number.isFinite(page) ? Math.max(0, Math.trunc(page)) : 0;
  return (
    <nav
      aria-label={label ?? t("pagination")}
      className="flex flex-wrap items-center gap-2"
    >
      {/* APIs expose only a next-page signal; never imply an unknown total. */}
      <Button
        size="compact"
        disabled={disabled || safePage <= 0}
        onClick={() => setPage(Math.max(0, safePage - 1))}
      >
        {t("previous")}
      </Button>
      <span role="status" className="muted text-sm">
        {t("page", { page: safePage + 1 })}
      </span>
      <Button
        size="compact"
        disabled={disabled || !more}
        onClick={() => setPage(safePage + 1)}
      >
        {t("next")}
      </Button>
    </nav>
  );
}
