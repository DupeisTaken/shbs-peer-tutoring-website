import { getLocale, getTranslations } from "next-intl/server";

import { PageContentsNav } from "~/app/_components/page-contents-nav";
import { PublicHeader } from "~/app/_components/public-header";
import { getSignedInWorkspaceHeader } from "~/app/_components/signed-in-workspace-header";
import { APP_TITLE, ORG_NAME, SUPPORT_EMAIL } from "~/server/branding";
import { getPrivacyPolicy, PRIVACY_POLICY_UPDATED } from "~/lib/privacy-policy";

export async function generateMetadata() {
  const policy = getPrivacyPolicy(await getLocale());
  return {
    title: `${policy.title} | ${APP_TITLE}`,
    description: policy.introduction,
  };
}

/** Public, repository-owned notice: no login, seed data or policy acceptance required. */
export default async function PrivacyPage() {
  const [locale, t] = await Promise.all([
    getLocale(),
    getTranslations("common"),
  ]);
  const policy = getPrivacyPolicy(locale);
  const signedInHeader = await getSignedInWorkspaceHeader({
    href: "/privacy",
    title: policy.title,
  });

  return (
    <div className="min-h-screen">
      {signedInHeader ?? (
        <PublicHeader
          href="/"
          showBack
          linkTitle={t("backToMain")}
          sticky={false}
          skipLabel={t("skipToContent")}
        />
      )}

      <main
        id="main-content"
        tabIndex={-1}
        className="focus-visible:outline-accent-500 mx-auto max-w-5xl px-4 py-8 focus-visible:outline-2 focus-visible:-outline-offset-2 sm:py-12"
      >
        {/* Explicit language keeps the English fallback accessible in other interface locales. */}
        <article lang={policy.lang} aria-labelledby="privacy-title">
          <div className="max-w-3xl border-b border-slate-200 pb-8">
            <p className="text-accent-700 text-sm font-semibold">{ORG_NAME}</p>
            <h1
              id="privacy-title"
              className="mt-3 text-4xl font-bold tracking-tight break-words text-slate-900 sm:text-5xl"
            >
              {policy.title}
            </h1>
            <p className="mt-5 text-lg leading-8 text-slate-600">
              {policy.introduction}
            </p>
            <p className="mt-4 text-sm text-slate-500">
              {policy.updatedLabel}:{" "}
              <time dateTime={PRIVACY_POLICY_UPDATED}>
                {PRIVACY_POLICY_UPDATED}
              </time>
            </p>
          </div>
          <div className="grid gap-10 pt-8 lg:grid-cols-[13rem_minmax(0,1fr)] lg:gap-12">
            <PageContentsNav
              label={policy.contentsLabel}
              items={[
                ...policy.sections.map(({ id, title }) => ({ id, title })),
                { id: "contact", title: policy.contactTitle },
              ]}
              variant="plain"
              headingAs="h2"
              hasStickyHeader={Boolean(signedInHeader)}
            />
            <div className="min-w-0 space-y-9">
              {policy.sections.map((section) => (
                <section
                  key={section.id}
                  id={section.id}
                  aria-labelledby={`${section.id}-title`}
                  className="scroll-mt-8 focus:outline-hidden focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
                >
                  <h2
                    id={`${section.id}-title`}
                    className="text-xl font-semibold tracking-tight text-slate-900"
                  >
                    {section.title}
                  </h2>
                  {section.paragraphs.map((paragraph) => (
                    <p
                      key={paragraph}
                      className="mt-3 leading-7 text-slate-600"
                    >
                      {paragraph}
                    </p>
                  ))}
                </section>
              ))}
              <section
                id="contact"
                aria-labelledby="contact-title"
                className="bg-accent-50 border-accent-200 scroll-mt-8 rounded-xl border p-6 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
              >
                <h2
                  id="contact-title"
                  className="text-xl font-semibold text-slate-900"
                >
                  {policy.contactTitle}
                </h2>
                <p className="mt-3 leading-7 text-slate-600">
                  {policy.contactBody}
                </p>
                {SUPPORT_EMAIL && (
                  <a
                    href={`mailto:${SUPPORT_EMAIL}`}
                    className="link mt-3 inline-flex min-h-11 items-center break-all"
                  >
                    {SUPPORT_EMAIL}
                  </a>
                )}
                <p className="mt-3 leading-7 text-slate-600">
                  {policy.contactFallback}
                </p>
              </section>
            </div>
          </div>
        </article>
      </main>
    </div>
  );
}
