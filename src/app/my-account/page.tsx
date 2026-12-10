import { pageMetadata } from "~/server/branding-metadata";
import { getMessages, getTranslations } from "next-intl/server";
import { WorkflowShell } from "~/app/_components/workflow-shell";
import { AccountSettings } from "~/app/_components/account-settings";
import { MergedIntlProvider } from "~/i18n/merged-intl-provider";
import { pickAccountReviewClientMessages } from "~/i18n/public-namespaces";
export async function generateMetadata() {
  return pageMetadata("workflows.settings");
}

export default async function Page() {
  const [t, messages] = await Promise.all([
    getTranslations("workflows"),
    getMessages(),
  ]);
  return (
    <MergedIntlProvider
      messages={pickAccountReviewClientMessages(messages ?? {})}
    >
      <WorkflowShell title={t("settings")} width="narrow">
        <AccountSettings embedded />
      </WorkflowShell>
    </MergedIntlProvider>
  );
}
