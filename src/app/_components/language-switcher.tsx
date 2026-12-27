"use client";

import { useLocale, useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useOptimistic, useState, useTransition } from "react";

import { setLocale } from "~/app/_actions/locale";
import { useEnabledLanguages } from "~/app/_components/intl-provider";
import { useHeaderMenuClose } from "~/app/_components/header-menu";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { isNextRedirectError } from "~/lib/client-server-action";

/**
 * Persists the locale to a cookie and refreshes server components. `compact`
 * restores the public desktop header height, while `compactAtDesktop` keeps
 * dashboard mobile controls touch-sized and trims only wide layouts.
 */
export function LanguageSwitcher({
  embedded = false,
  compact = false,
  compactAtDesktop = false,
}: {
  embedded?: boolean;
  compact?: boolean;
  compactAtDesktop?: boolean;
}) {
  const locale = useLocale();
  const t = useTranslations("common");
  const errorRecovery = useTranslations("errorRecovery");
  const closeHeaderMenu = useHeaderMenuClose();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [optimisticLocale, setOptimisticLocale] = useOptimistic(locale);
  const [switchFailed, setSwitchFailed] = useState(false);
  // Server-provided enabled languages (30s TTL-cached in RootLayout) eliminate
  // a client tRPC round-trip and keep @trpc/@tanstack/superjson out of public routes.
  const options = useEnabledLanguages();

  const heightClass = embedded
    ? "h-11 w-full text-base lg:text-sm"
    : compact
      ? "h-8 text-base lg:text-[13px]"
      : compactAtDesktop
        ? "h-11 text-base lg:h-8 lg:text-[13px]"
        : "h-11 text-base lg:text-[13px]";

  const select = (
    <select
      aria-label={t("language")}
      className={`select py-0 font-medium text-slate-700 disabled:cursor-wait ${
        embedded
          ? "h-11 w-full text-base lg:text-sm"
          : `control-compact field-auto rounded-full border-slate-200/90 bg-slate-50/90 ps-3 shadow-none enabled:hover:border-slate-300 enabled:hover:bg-slate-100 ${heightClass}`
      }`}
      value={optimisticLocale}
      disabled={pending}
      onChange={(e) => {
        const next = e.target.value;
        closeHeaderMenu();
        setSwitchFailed(false);
        startTransition(async () => {
          setOptimisticLocale(next);
          try {
            await setLocale(next);
            router.refresh();
          } catch (error) {
            if (isNextRedirectError(error)) throw error;
            setSwitchFailed(true);
          }
        });
      }}
    >
      {options.map((l) => (
        <option key={l.code} value={l.code} lang={l.code} translate="no">
          {l.label}
        </option>
      ))}
    </select>
  );

  const errorToast = switchFailed ? (
    <StatusToast
      tone="error"
      announcement="alert"
      onDismiss={() => setSwitchFailed(false)}
    >
      {errorRecovery("network")}
    </StatusToast>
  ) : null;

  if (embedded) {
    return (
      <label className="mt-4 block">
        <span className="mb-2 block text-xs font-semibold tracking-wide text-slate-500 uppercase">
          {t("language")}
        </span>
        {select}
        {errorToast}
      </label>
    );
  }

  return (
    <>
      {select}
      {errorToast}
    </>
  );
}
