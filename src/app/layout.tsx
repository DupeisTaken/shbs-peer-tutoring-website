import "~/styles/globals.css";

import { Suspense } from "react";
import { GeistSans } from "geist/font/sans";
import { cookies } from "next/headers";
import { getLocale, getMessages, getTimeZone } from "next-intl/server";

import { TRPCReactProvider } from "~/trpc/react";
import { IntlProvider } from "~/app/_components/intl-provider";
import { BRANDING } from "~/lib/branding";
import { BrandingProvider } from "~/app/_components/branding-provider";
import { brandingMetadata } from "~/server/branding-metadata";
import { DEFAULT_THEME, THEME_COOKIE, isTheme } from "~/lib/theme";
import { StudentPolicyGate } from "~/app/_components/student-policy-gate";
import { NavigationHistoryTracker } from "~/app/_components/back-button";
import { auth } from "~/server/auth";
import { sessionIdentity } from "~/lib/session-identity";
import { TranslationIntentRecoveryLink } from "~/app/_components/translation-intent-recovery-link";
import {
  PUBLIC_CLIENT_MESSAGE_NAMESPACES,
  pickClientMessages,
} from "~/i18n/public-namespaces";

export async function generateMetadata() {
  return brandingMetadata();
}

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const [locale, messages, timeZone, cookieStore, session] = await Promise.all([
    getLocale(),
    getMessages(),
    getTimeZone(),
    cookies(),
    auth(),
  ]);
  const themeCookie = cookieStore.get(THEME_COOKIE)?.value;
  const theme = isTheme(themeCookie) ? themeCookie : DEFAULT_THEME;
  const identity = sessionIdentity(session);
  // Scope client-serialized messages on unauthenticated routes (e.g. /signin) so
  // staff/admin catalogs are not shipped in public HTML. Cookie-changing sign-in
  // refreshes RootLayout with the authenticated session and full message catalog.
  const clientMessages = session?.user
    ? messages
    : pickClientMessages(messages, PUBLIC_CLIENT_MESSAGE_NAMESPACES);
  return (
    <html lang={locale} data-theme={theme} className={GeistSans.variable}>
      <body>
        <IntlProvider
          locale={locale}
          messages={clientMessages}
          timeZone={timeZone}
        >
          <BrandingProvider branding={BRANDING}>
            <NavigationHistoryTracker />
            <TRPCReactProvider identity={identity}>
              {session?.user?.id && (
                <>
                  <TranslationIntentRecoveryLink actorId={session.user.id} />
                  <Suspense fallback={null}>
                    <StudentPolicyGate />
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
