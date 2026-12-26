import { pageMetadata } from "~/server/branding-metadata";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { requireAdminMessagesPageActor } from "~/server/auth/page-guards";
import { isMessageSupervisor } from "~/lib/messaging";
import { MessageInbox } from "~/app/_components/message-inbox";

export async function generateMetadata() {
  return pageMetadata("workflows.messages");
}

export default async function Page() {
  const { actor } = await requireAdminMessagesPageActor({
    supervisorOnly: false,
  });
  const t = await getTranslations("workflows");
  const m = await getTranslations("messaging");
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="page-title">{t("messages")}</h1>
        {isMessageSupervisor(actor.role) && (
          <Link className="btn-secondary" href="/admin/messages/supervision">
            {m("supervision")}
          </Link>
        )}
      </div>
      <MessageInbox />
    </div>
  );
}
