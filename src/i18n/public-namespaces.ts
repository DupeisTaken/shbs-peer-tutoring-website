import type { AbstractIntlMessages } from "next-intl";

/**
 * Top-level message namespaces reachable by client components on unauthenticated public routes
 * (`/signin`, `/`, `/about`, `/privacy`, `/help/*`, `/p/*`, signup/registration/recovery flows,
 * and route error/not-found boundaries).
 *
 * `RootLayout` scopes `<IntlProvider>` to these namespaces when `session?.user` is absent,
 * avoiding serializing ~310 KB of admin/staff/tutor-only messages into every public HTML response.
 * Authenticated sessions receive the complete message catalog.
 *
 * Keep synchronized with `src/i18n/public-namespaces.test.ts`, which walks the public import graph.
 */
export const PUBLIC_CLIENT_MESSAGE_NAMESPACES = [
  "academics",
  "accountInvitation",
  "accountProfile",
  "auth",
  "captcha",
  "codes",
  "combineRecords",
  "common",
  "components",
  "helpNav",
  "historicalAcademics",
  "historicalInvitation",
  "nameFields",
  "pageRecovery",
  "participantNames",
  "personName",
  "profilePolicy",
  "public",
  "recoveryWorkflow",
  "recruitment",
  "registrationFlow",
  "requestAppeal",
  "signupAppeal",
  "signupBanner",
  "signupEditing",
  "signupFields",
  "signupProtection",
  "signupSections",
  "signupTransition",
  "survey",
  "tablePatterns",
  "tuteeHistory",
  "tuteePortal",
  "uiPatterns",
  "unsubscribe",
  "workflow",
  "workflows",
] as const;

/** Return a shallow subset of top-level message namespaces for client serialization. */
export function pickClientMessages(
  messages: AbstractIntlMessages,
  namespaces: readonly string[],
): AbstractIntlMessages {
  const picked: AbstractIntlMessages = {};
  for (const namespace of namespaces) {
    if (Object.hasOwn(messages, namespace)) {
      picked[namespace] = messages[namespace]!;
    }
  }
  return picked;
}
