"use client";

import { memo, useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import { shortSignupHref } from "~/lib/public-signup-links";
import {
  resolveSignedInLink,
  type SignedInLinkMap,
} from "~/lib/signed-in-landing-links";

const STATIC_MARKDOWN_COMPONENTS: Components = {
  h1: ({ node: _n, children: headingChildren, ...p }) => (
    <h2
      className="mt-4 mb-2 text-lg font-semibold text-slate-900 first:mt-0"
      {...p}
    >
      {headingChildren}
    </h2>
  ),
  h2: ({ node: _n, children: headingChildren, ...p }) => (
    <h2
      className="mt-4 mb-1 text-base font-semibold text-slate-900"
      {...p}
    >
      {headingChildren}
    </h2>
  ),
  h3: ({ node: _n, children: headingChildren, ...p }) => (
    <h3
      className="mt-4 mb-1 text-sm font-semibold text-slate-900"
      {...p}
    >
      {headingChildren}
    </h3>
  ),
  p: ({ node: _n, ...p }) => <p className="my-2" {...p} />,
  ul: ({ node: _n, ...p }) => (
    <ul className="my-2 list-disc space-y-1 ps-5" {...p} />
  ),
  ol: ({ node: _n, ...p }) => (
    <ol className="my-2 list-decimal space-y-1 ps-5" {...p} />
  ),
  li: ({ node: _n, ...p }) => <li className="leading-relaxed" {...p} />,
  strong: ({ node: _n, ...p }) => (
    <strong className="font-semibold text-slate-900" {...p} />
  ),
  em: ({ node: _n, ...p }) => <em className="italic" {...p} />,
  code: ({ node: _n, ...p }) => (
    <code
      className="rounded bg-slate-100 px-1 py-0.5 font-mono text-xs text-slate-800"
      {...p}
    />
  ),
  hr: () => <hr className="my-4 border-slate-200" />,
  // Present legacy CMS links consistently without altering stored document evidence.
  a: ({ node: _n, href, children: linkChildren, ...p }) => (
    <a
      className="link underline decoration-accent-700/60 underline-offset-2"
      target="_blank"
      rel="noopener noreferrer"
      {...p}
      href={href ? shortSignupHref(href) : href}
    >
      {linkChildren}
    </a>
  ),
  // Inserted images (e.g. uploaded landing-page art at /api/images/<id>). Constrained,
  // rounded, and lazy so a large image never blows out the column.
  img: ({ node: _n, alt, ...p }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className="my-3 h-auto max-w-full rounded-lg border border-slate-200"
      alt={alt ?? ""}
      loading="lazy"
      {...p}
    />
  ),
  blockquote: ({ node: _n, ...p }) => (
    <blockquote
      className="my-2 border-s-2 border-slate-200 ps-3 text-slate-600"
      {...p}
    />
  ),
};

/**
 * Render trusted markdown (the admin-edited policy documents) with the app's typography.
 * Pages own their H1; embedded document titles start at H2.
 * CommonMark only — no raw HTML is rendered, so it's safe even though the source is editable.
 */
export const Markdown = memo(function Markdown({
  children,
  signedInLinks,
}: {
  children: string;
  signedInLinks?: SignedInLinkMap;
}) {
  const components = useMemo<Components>(() => {
    if (!signedInLinks) return STATIC_MARKDOWN_COMPONENTS;
    return {
      ...STATIC_MARKDOWN_COMPONENTS,
      a: ({ node: _n, href, children: linkChildren, ...p }) => {
        const replacement = href
          ? resolveSignedInLink(href, signedInLinks)
          : null;
        if (replacement) {
          return (
            <a
              className="link underline decoration-accent-700/60 underline-offset-2"
              {...p}
              href={replacement.href}
            >
              {replacement.label}
            </a>
          );
        }
        return (
          <a
            className="link underline decoration-accent-700/60 underline-offset-2"
            target="_blank"
            rel="noopener noreferrer"
            {...p}
            href={href ? shortSignupHref(href) : href}
          >
            {linkChildren}
          </a>
        );
      },
    };
  }, [signedInLinks]);

  return <ReactMarkdown components={components}>{children}</ReactMarkdown>;
});
