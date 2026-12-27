import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";

import { requireTutorPageActor } from "~/server/auth/page-guards";
import { db } from "~/server/db";
import { pageMetadata } from "~/server/branding-metadata";
import { localizedPolicy } from "~/server/policy";
import { ServerMarkdown } from "~/app/_components/server-markdown";

export async function generateMetadata() {
  return pageMetadata("tutor.nav.handbook");
}

/**
 * Tutor-facing read-only view of the tutor policy/handbook, in the active UI locale (English
 * fallback). The same admin-edited document shown in the application agreement modal.
 */
export default async function HandbookPage() {
  await requireTutorPageActor();
  const [t, locale] = await Promise.all([getTranslations(), getLocale()]);
  const policy = await localizedPolicy(db, "tutor-policy", locale);

  return (
    <main id="main-content" tabIndex={-1} className="mx-auto max-w-3xl space-y-4 px-4 py-6 sm:py-8 lg:px-6">
      <div className="space-y-1">
        <Link
          href="/dashboard"
          className="link inline-flex min-h-11 items-center text-sm lg:min-h-8"
        >
          <span aria-hidden="true">←</span> {t("tutor.settings.backToDashboard")}
        </Link>
        <h1 className="page-title">
          {policy?.title ?? t("tutor.nav.handbook")}
        </h1>
      </div>
      {policy ? (
        <div className="card p-6 text-sm leading-relaxed text-slate-700">
          <ServerMarkdown>{policy.body}</ServerMarkdown>
        </div>
      ) : (
        <p className="muted">{t("tutor.handbook.empty")}</p>
      )}
    </main>
  );
}
