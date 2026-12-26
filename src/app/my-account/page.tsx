import { headers } from "next/headers";
import { getLocale, getTranslations } from "next-intl/server";
import { pageMetadata } from "~/server/branding-metadata";
import { WorkflowShell } from "~/app/_components/workflow-shell";
import { AccountSettings } from "~/app/_components/account-settings";
import { MergedIntlProvider } from "~/i18n/merged-intl-provider";
import { prepareAccountReviewClientI18nBundle } from "~/server/i18n/client-bundle";
import { CSP_NONCE_HEADER } from "~/server/security-headers";

export async function generateMetadata() {
  return pageMetadata("workflows.settings");
}

async function readNonce(): Promise<string | undefined> {
  try {
    return (await headers()).get(CSP_NONCE_HEADER) ?? undefined;
  } catch {
    return undefined;
  }
}

export default async function Page() {
  const [t, locale, nonce] = await Promise.all([
    getTranslations("workflows"),
    getLocale(),
    readNonce(),
  ]);
  const accountReviewBundle =
    await prepareAccountReviewClientI18nBundle(locale);
  return (
    <>
      {/* Serve the immutable account-review catalog delta via a browser-cached external
          script instead of re-serializing it inline into every /my-account SSR response. */}
      {/* eslint-disable-next-line @next/next/no-sync-scripts */}
      <script src={accountReviewBundle.scriptUrl} nonce={nonce} />
      <MergedIntlProvider
        bundleId={accountReviewBundle.bundleId}
        scriptUrl={accountReviewBundle.scriptUrl}
        overrides={accountReviewBundle.overrides}
      >
        <WorkflowShell title={t("settings")} width="narrow">
          <AccountSettings embedded />
        </WorkflowShell>
      </MergedIntlProvider>
    </>
  );
}
