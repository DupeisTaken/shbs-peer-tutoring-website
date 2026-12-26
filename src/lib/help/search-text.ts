import type { HelpArticle, HelpLocale } from "./types";

/**
 * Build the normalized full-text search blob for a single authorized Help article in `locale`.
 * Served on demand via `/api/help/search-index` rather than serialized inline into `/help` SSR HTML.
 */
export function buildHelpSearchText(
  article: HelpArticle,
  locale: HelpLocale,
): string {
  return [
    article.title[locale],
    article.summary[locale],
    article.expected[locale],
    article.route,
    ...article.covers,
    ...article.prerequisites.map((item) => item[locale]),
    ...article.steps.flatMap((step) => [
      step.title[locale],
      step.body[locale],
      step.focus?.[locale] ?? "",
    ]),
    ...article.explanation.map((item) => item[locale]),
    ...article.troubleshooting.flatMap((item) => [
      item.problem[locale],
      item.solution[locale],
    ]),
  ]
    .join(" ")
    .normalize("NFKC")
    .toLocaleLowerCase(locale);
}
