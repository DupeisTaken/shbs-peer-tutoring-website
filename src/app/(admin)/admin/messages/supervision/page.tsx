import { pageMetadata } from "~/server/branding-metadata";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { requireAdminMessagesPageActor } from "~/server/auth/page-guards";
import { MessageAdmin } from "~/app/_components/message-admin";
export async function generateMetadata() {
  return pageMetadata("messaging.supervision");
}

export default async function Page() {
  await requireAdminMessagesPageActor({ supervisorOnly: true });
  const t = await getTranslations("messaging");
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="page-title">{t("supervision")}</h1>
        <Link className="btn-secondary" href="/admin/messages">
          {t("ownInbox")}
        </Link>
      </div>
      <MessageAdmin />
    </div>
  );
}
