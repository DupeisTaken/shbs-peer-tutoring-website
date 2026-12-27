import { brandingMetadata, pageMetadata } from "~/server/branding-metadata";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import {
  checkRequestActorEligibility,
  requireAdminMessagesPageActor,
} from "~/server/auth/page-guards";
import { MessageAdmin } from "~/app/_components/message-admin";
export async function generateMetadata() {
  const eligibility = await checkRequestActorEligibility({
    requireMessageSupervisor: true,
  });
  if (!eligibility.ok) return brandingMetadata();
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
