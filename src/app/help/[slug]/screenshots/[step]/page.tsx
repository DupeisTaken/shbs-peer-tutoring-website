import Link from "next/link";
import { notFound } from "next/navigation";
import { getLocale } from "next-intl/server";
import { helpArticles } from "~/lib/help/catalogue";
import {
  getHelpScreenshot,
  getStepCaptureViews,
  stepForCaptureView,
} from "~/lib/help/screenshots";
import { helpLocale } from "~/lib/help/types";
import { brandingMetadata } from "~/server/branding-metadata";
import { getHelpAccess } from "~/server/help/access";
import { AnnotatedScreenshot } from "../../../annotated-screenshot";
import { helpCopy } from "../../../copy";
import { annotationLabels } from "../../../screenshot-annotations";

/** Gate full-screenshot titles behind the same article, step, view and capture
 * checks so restricted guide or step names are never leaked. */
export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; step: string }>;
  searchParams?: Promise<{ view?: string | string[] }>;
}) {
  const [requested, rawLocale, access, query] = await Promise.all([
    params,
    getLocale(),
    getHelpAccess(),
    searchParams ?? Promise.resolve({} as { view?: string | string[] }),
  ]);
  const locale = helpLocale(rawLocale);
  const article = helpArticles.find((item) => item.slug === requested.slug);
  if (!article || !access.audiences.includes(article.audience)) {
    return brandingMetadata(helpCopy[locale].title);
  }
  if (!/^[1-9]\d*$/.test(requested.step)) {
    return brandingMetadata(helpCopy[locale].title);
  }
  const stepNumber = Number(requested.step);
  if (!Number.isSafeInteger(stepNumber) || stepNumber > article.steps.length) {
    return brandingMetadata(helpCopy[locale].title);
  }
  const step = article.steps[stepNumber - 1]!;
  const viewNumber =
    query.view === undefined
      ? 1
      : typeof query.view === "string" && /^[1-9]\d*$/.test(query.view)
        ? Number(query.view)
        : Number.NaN;
  if (!Number.isSafeInteger(viewNumber)) {
    return brandingMetadata(helpCopy[locale].title);
  }
  const selected = getStepCaptureViews(step).find(
    (view) => view.view === viewNumber,
  );
  if (!selected || !getHelpScreenshot(selected.id, locale)) {
    return brandingMetadata(helpCopy[locale].title);
  }
  return brandingMetadata(`${step.title[locale]} · ${article.title[locale]}`);
}

/** Resolve the live article allowlist before returning a full-size image view.
 * The underlying unchanged JPEG also retains its separate protected route. */
export default async function HelpStepScreenshotPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string; step: string }>;
  searchParams?: Promise<{ view?: string | string[] }>;
}) {
  const [requested, rawLocale, access, query] = await Promise.all([
    params,
    getLocale(),
    getHelpAccess(),
    searchParams ?? Promise.resolve({} as { view?: string | string[] }),
  ]);
  const article = helpArticles.find((item) => item.slug === requested.slug);
  if (!article || !access.audiences.includes(article.audience)) notFound();
  if (!/^[1-9]\d*$/.test(requested.step)) notFound();
  const stepNumber = Number(requested.step);
  if (!Number.isSafeInteger(stepNumber) || stepNumber > article.steps.length)
    notFound();
  const step = article.steps[stepNumber - 1]!;
  const viewNumber =
    query.view === undefined
      ? 1
      : typeof query.view === "string" && /^[1-9]\d*$/.test(query.view)
        ? Number(query.view)
        : Number.NaN;
  if (!Number.isSafeInteger(viewNumber)) notFound();
  const views = getStepCaptureViews(step);
  const selected = views.find((view) => view.view === viewNumber);
  if (!selected) notFound();
  const locale = helpLocale(rawLocale);
  const screenshot = getHelpScreenshot(selected.id, locale);
  if (!screenshot) notFound();
  const copy = annotationLabels[locale];
  const frameStep = stepForCaptureView(step, viewNumber);
  const rawHref = `/api/help/images/${screenshot.id}?locale=${locale}`;
  const fallbackLanguage =
    screenshot.locale !== locale
      ? screenshot.locale === "zh"
        ? helpCopy[locale].chinese
        : helpCopy[locale].english
      : undefined;
  return (
    <main
      id="main-content"
      tabIndex={-1}
      lang={locale}
      dir="ltr"
      className="focus-visible:outline-accent-500 mx-auto max-w-[1600px] space-y-5 px-4 py-6 focus-visible:outline-2 focus-visible:-outline-offset-2"
    >
      <header className="space-y-3">
        <Link
          href={`/help/${article.slug}#step-${stepNumber}`}
          className="link inline-flex min-h-11 items-center"
        >
          <span aria-hidden="true">←</span> {copy.back}
        </Link>
        <p className="text-sm text-slate-600">
          {article.title[locale]} · {stepNumber}
        </p>
        <h1 className="page-title">{step.title[locale]}</h1>
        <p className="max-w-3xl text-sm leading-7 text-slate-700">
          {step.body[locale]}
        </p>
        <p className="text-sm leading-6 text-slate-600">{copy.pan}</p>
        {views.length > 1 && (
          <nav
            aria-label={
              locale === "zh" ? "本步骤截图" : "Screenshots for this step"
            }
            className="flex flex-wrap gap-2"
          >
            {views.map((view) => (
              <Link
                key={view.view}
                prefetch={false}
                href={`/help/${article.slug}/screenshots/${stepNumber}${view.view === 1 ? "" : `?view=${view.view}`}`}
                aria-current={view.view === viewNumber ? "page" : undefined}
                className={
                  view.view === viewNumber
                    ? "btn-primary inline-flex min-h-11 items-center"
                    : "btn-secondary inline-flex min-h-11 items-center"
                }
              >
                {locale === "zh" ? "视图" : "View"} {view.view}
              </Link>
            ))}
          </nav>
        )}
        <a
          href={rawHref}
          target="_blank"
          rel="noopener noreferrer"
          className="btn-secondary inline-flex min-h-11 items-center"
        >
          {copy.original}
        </a>
      </header>
      <figure className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        <div
          className="focus-visible:ring-accent-500 overflow-auto focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-hidden forced-colors:focus-visible:-outline-offset-2"
          tabIndex={0}
          role="region"
          aria-label={copy.open}
        >
          <div style={{ width: screenshot.viewport.width }}>
            <AnnotatedScreenshot
              step={frameStep}
              screenshot={screenshot}
              locale={locale}
              src={rawHref}
              alt={screenshot.state?.[locale] ?? step.title[locale]}
            />
          </div>
        </div>
        {fallbackLanguage && (
          <figcaption className="border-t border-slate-200 px-4 py-2 text-xs leading-5 text-slate-600 sm:px-5">
            {fallbackLanguage}
          </figcaption>
        )}
      </figure>
    </main>
  );
}
