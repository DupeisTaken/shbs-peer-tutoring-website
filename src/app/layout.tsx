import "~/styles/globals.css";

import { Suspense } from "react";
import { GeistSans } from "geist/font/sans";
import { cookies, headers } from "next/headers";
import { getLocale, getTimeZone } from "next-intl/server";

import { TRPCReactProvider } from "~/trpc/react";
import { IntlProvider } from "~/app/_components/intl-provider";
import { BRANDING } from "~/lib/branding";
import { BrandingProvider } from "~/app/_components/branding-provider";
import { brandingMetadata } from "~/server/branding-metadata";
import { DEFAULT_THEME, THEME_COOKIE, isTheme } from "~/lib/theme";
import { SignedInGates } from "~/app/_components/signed-in-gates";
import { NavigationHistoryTracker } from "~/app/_components/back-button";
import { auth } from "~/server/auth";
import { sessionIdentity } from "~/lib/session-identity";
import { TranslationIntentRecoveryLink } from "~/app/_components/translation-intent-recovery-link";
import { prepareRootClientI18nBundle } from "~/server/i18n/client-bundle";
import { CSP_NONCE_HEADER } from "~/server/security-headers";

export async function generateMetadata() {
  return brandingMetadata();
}

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const [locale, timeZone, cookieStore, requestHeaders, session] =
    await Promise.all([
      getLocale(),
      getTimeZone(),
      cookies(),
      headers(),
      auth(),
    ]);
  const nonce = requestHeaders.get(CSP_NONCE_HEADER) ?? undefined;
  const themeCookie = cookieStore.get(THEME_COOKIE)?.value;
  const theme = isTheme(themeCookie) ? themeCookie : DEFAULT_THEME;
  const identity = sessionIdentity(session);
  // Serve the immutable base locale catalog via a content-hashed external script
  // (cached forever in the browser, populated on globalThis for SSR) so repeat
  // SSR HTML payloads avoid re-serializing 118-227 KB of static translation JSON.
  const i18nBundle = await prepareRootClientI18nBundle(
    locale,
    session?.user ? "signed-in" : "public",
  );
  return (
    <html lang={locale} data-theme={theme} className={GeistSans.variable}>
      <head>
        {/* eslint-disable-next-line @next/next/no-sync-scripts */}
        <script src={i18nBundle.scriptUrl} nonce={nonce} />
      </head>
      <body>
        <IntlProvider
          locale={locale}
          bundleId={i18nBundle.bundleId}
          scriptUrl={i18nBundle.scriptUrl}
          overrides={i18nBundle.overrides}
          timeZone={timeZone}
        >
          <BrandingProvider branding={BRANDING}>
            <NavigationHistoryTracker />
            <TRPCReactProvider identity={identity}>
              {session?.user?.id && (
                <>
                  <TranslationIntentRecoveryLink actorId={session.user.id} />
                  <Suspense fallback={null}>
                    <SignedInGates />
                  </Suspense>
                </>
              )}
              {children}
            </TRPCReactProvider>
          </BrandingProvider>
        </IntlProvider>
      </body>
    </html>
  );
}
