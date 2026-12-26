import * as nextIntl from "next-intl";
import {
  HELP_ACCOUNT_SETUP_HANDBOOK,
  accountSetupHandbookSummary,
  accountSetupHandbookTitle,
} from "~/lib/help/account-setup-content";
import { helpArticles, helpAudienceTitles } from "~/lib/help/catalogue";
import type { HelpAudience, HelpLocale } from "~/lib/help/types";
import { helpCopy } from "./copy";

function useSafeHelpGuideCount(locale: HelpLocale): (count: number) => string {
  const fallback = (count: number) =>
    locale === "zh"
      ? `${count} 篇指南`
      : `${count} ${count === 1 ? "guide" : "guides"}`;
  try {
    const t = nextIntl.useTranslations("helpNav");
    return (count: number) => {
      try {
        if (typeof t.has === "function" && !t.has("guideCount")) {
          return fallback(count);
        }
        const formatted = t("guideCount", { count });
        return formatted &&
          formatted !== "guideCount" &&
          formatted !== "helpNav.guideCount"
          ? formatted
          : fallback(count);
      } catch {
        return fallback(count);
      }
    };
  } catch {
    return fallback;
  }
}

/** Shared offline handbook download cards used on Help Center (everyone's permitted
 * editions plus the public Account Setup & Program Conventions guide) and
 * Management → Administration → PDF handbooks (staff distribution). */
export function HelpHandbookDownloads({
  audiences,
  locale,
  headingLevel = "h2",
}: {
  audiences: HelpAudience[];
  locale: HelpLocale;
  headingLevel?: "h2" | "h3";
}) {
  const copy = helpCopy[locale];
  const formatGuideCount = useSafeHelpGuideCount(locale);
  const Heading = headingLevel;
  const available = audiences.filter((audience) =>
    helpArticles.some((article) => article.audience === audience),
  );
  const accountSetupTitle = accountSetupHandbookTitle[locale];

  return (
    <div className="grid gap-4 md:grid-cols-2">
      <section
        key={HELP_ACCOUNT_SETUP_HANDBOOK}
        className="card flex flex-col justify-between p-4 sm:p-5"
        aria-labelledby={`handbook-${HELP_ACCOUNT_SETUP_HANDBOOK}`}
      >
        <div>
          <Heading
            id={`handbook-${HELP_ACCOUNT_SETUP_HANDBOOK}`}
            className="section-title"
          >
            {accountSetupTitle}
          </Heading>
          <p className="mt-1.5 text-sm leading-6 text-slate-600">
            {accountSetupHandbookSummary[locale]}
          </p>
        </div>
        <div
          className="mt-4 flex flex-wrap gap-2.5"
          role="group"
          aria-label={`${accountSetupTitle} — ${copy.pdfLanguage}`}
        >
          <a
            href={`/api/help/pdf/${HELP_ACCOUNT_SETUP_HANDBOOK}?locale=en`}
            className="btn-secondary inline-flex min-h-11 items-center text-sm lg:min-h-9"
            download
          >
            {copy.download} · English
          </a>
          <a
            href={`/api/help/pdf/${HELP_ACCOUNT_SETUP_HANDBOOK}?locale=zh`}
            className="btn-secondary inline-flex min-h-11 items-center text-sm lg:min-h-9"
            download
          >
            {copy.download} · 中文
          </a>
        </div>
      </section>
      {available.map((audience) => {
        const count = helpArticles.filter(
          (article) => article.audience === audience,
        ).length;
        return (
          <section
            key={audience}
            className="card flex flex-col justify-between p-4 sm:p-5"
            aria-labelledby={`handbook-${audience}`}
          >
            <div>
              <Heading id={`handbook-${audience}`} className="section-title">
                {helpAudienceTitles[audience][locale]}
              </Heading>
              <p className="mt-1.5 text-sm text-slate-600">
                {formatGuideCount(count)}
              </p>
            </div>
            <div
              className="mt-4 flex flex-wrap gap-2.5"
              role="group"
              aria-label={`${helpAudienceTitles[audience][locale]} — ${copy.pdfLanguage}`}
            >
              <a
                href={`/api/help/pdf/${audience}?locale=en`}
                className="btn-secondary inline-flex min-h-11 items-center text-sm lg:min-h-9"
                download
              >
                {copy.download} · English
              </a>
              <a
                href={`/api/help/pdf/${audience}?locale=zh`}
                className="btn-secondary inline-flex min-h-11 items-center text-sm lg:min-h-9"
                download
              >
                {copy.download} · 中文
              </a>
            </div>
          </section>
        );
      })}
    </div>
  );
}
