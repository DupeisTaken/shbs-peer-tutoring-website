"use client";

import { useEffect, useSyncExternalStore } from "react";

type GlobalErrorLocale = "en" | "zh" | "es" | "fr" | "de" | "ja" | "ko" | "el";

type GlobalErrorCopy = {
  title: string;
  body: string;
  retry: string;
  home: string;
};

const GLOBAL_ERROR_COPY: Record<GlobalErrorLocale, GlobalErrorCopy> = {
  en: {
    title: "Could Not Load Page",
    body: "We could not load this page. Try again or return to the home page.",
    retry: "Try again",
    home: "Home",
  },
  zh: {
    title: "页面加载出错",
    body: "暂时无法加载此页面。请重试或返回主页。",
    retry: "重试",
    home: "首页",
  },
  es: {
    title: "No se pudo cargar la página",
    body: "No pudimos cargar esta página. Inténtalo de nuevo o vuelve a la página principal.",
    retry: "Intentar de nuevo",
    home: "Inicio",
  },
  fr: {
    title: "Impossible de charger la page",
    body: "Impossible de charger cette page. Réessayez ou retournez à l’accueil.",
    retry: "Réessayer",
    home: "Accueil",
  },
  de: {
    title: "Seite konnte nicht geladen werden",
    body: "Diese Seite konnte nicht geladen werden. Versuchen Sie es erneut oder kehren Sie zur Startseite zurück.",
    retry: "Erneut versuchen",
    home: "Startseite",
  },
  ja: {
    title: "ページを読み込めませんでした",
    body: "このページを読み込めませんでした。もう一度試すか、ホームページに戻ってください。",
    retry: "再試行",
    home: "ホーム",
  },
  ko: {
    title: "페이지를 불러올 수 없습니다",
    body: "이 페이지를 불러올 수 없습니다. 다시 시도하거나 홈으로 돌아가세요.",
    retry: "다시 시도",
    home: "홈",
  },
  el: {
    title: "Δεν ήταν δυνατή η φόρτωση της σελίδας",
    body: "Δεν ήταν δυνατή η φόρτωση αυτής της σελίδας. Δοκιμάστε ξανά ή επιστρέψτε στην αρχική σελίδα.",
    retry: "Δοκιμάστε ξανά",
    home: "Αρχική",
  },
};

const RTL_PRIMARY_SUBTAGS = new Set([
  "ar",
  "he",
  "fa",
  "ur",
  "ps",
  "sd",
  "ug",
  "yi",
  "dv",
  "ku",
  "ckb",
  "arc",
]);

function localeDirection(locale: string): "rtl" | "ltr" {
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return RTL_PRIMARY_SUBTAGS.has(primary) ? "rtl" : "ltr";
}

function matchSupportedLocale(
  tag: string | null | undefined,
): GlobalErrorLocale | null {
  if (!tag) return null;
  const primary = tag.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return Object.hasOwn(GLOBAL_ERROR_COPY, primary)
    ? (primary as GlobalErrorLocale)
    : null;
}

function readLocaleCookie(): string | null {
  if (typeof document === "undefined") return null;
  const match = /(?:^|;\s*)NEXT_LOCALE=([^;]+)/.exec(document.cookie);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1].trim());
  } catch {
    return match[1].trim();
  }
}

function getClientLocale(): GlobalErrorLocale {
  const fromCookie = matchSupportedLocale(readLocaleCookie());
  if (fromCookie) return fromCookie;
  if (typeof navigator !== "undefined") {
    const fromNav = matchSupportedLocale(navigator.language);
    if (fromNav) return fromNav;
  }
  return "en";
}

function getServerLocale(): GlobalErrorLocale {
  return "en";
}

const subscribeNoop = () => () => undefined;

function sanitizeDigest(digest: unknown): string | null {
  if (typeof digest !== "string") return null;
  const trimmed = digest.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 64);
}

/** Standalone root-layout safety net; renders without relying on providers, router context, or stylesheets. */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const locale = useSyncExternalStore(
    subscribeNoop,
    getClientLocale,
    getServerLocale,
  );
  const copy = GLOBAL_ERROR_COPY[locale];
  const digest = sanitizeDigest(error?.digest);

  useEffect(() => {
    if (digest) {
      console.error("[GlobalError]", { digest });
    }
  }, [digest]);

  return (
    <html lang={locale} dir={localeDirection(locale)}>
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          background: "#f8fafc",
          color: "#0f172a",
          fontFamily: "system-ui, -apple-system, sans-serif",
          padding: "24px",
        }}
      >
        <main
          style={{
            maxWidth: "440px",
            width: "100%",
            background: "#ffffff",
            border: "1px solid #e2e8f0",
            borderRadius: "12px",
            padding: "24px",
          }}
        >
          <div role="alert">
            <h1
              style={{ margin: "0 0 8px", fontSize: "20px", fontWeight: 700 }}
            >
              {copy.title}
            </h1>
            <p
              style={{
                margin: "0 0 12px",
                fontSize: "14px",
                color: "#475569",
              }}
            >
              {copy.body}
            </p>
            {digest && (
              <p
                style={{
                  margin: "0 0 16px",
                  fontSize: "12px",
                  fontFamily: "ui-monospace, SFMono-Regular, monospace",
                  color: "#64748b",
                }}
              >
                {digest}
              </p>
            )}
          </div>
          <div
            style={{
              display: "flex",
              gap: "10px",
              flexWrap: "wrap",
              marginTop: "16px",
            }}
          >
            <button
              type="button"
              onClick={() => reset()}
              style={{
                minHeight: "44px",
                padding: "8px 16px",
                borderRadius: "6px",
                border: "none",
                background: "#4338ca",
                color: "#ffffff",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {copy.retry}
            </button>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- root error boundary must not depend on Next router context */}
            <a
              href="/"
              style={{
                minHeight: "44px",
                padding: "8px 16px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                fontWeight: 600,
                textDecoration: "none",
                display: "inline-flex",
                alignItems: "center",
              }}
            >
              {copy.home}
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
