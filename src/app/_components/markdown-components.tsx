import type { Components } from "react-markdown";
import { shortSignupHref } from "~/lib/public-signup-links";
import {
  resolveSignedInLink,
  type SignedInLinkMap,
} from "~/lib/signed-in-landing-links";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ALLOWED_HREF_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);

function isSafeRootRelativePath(value: string): boolean {
  return (
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("\\")
  );
}

/**
 * Strict URL allowlist shared by `<Markdown>` and `<ServerMarkdown>`:
 * - For `img src` (`key === "src"`): allows only safe root-relative paths
 *   (e.g. `/api/images/...`), blocking external hosts, protocol-relative URLs,
 *   and non-path schemes.
 * - For `a href` (`key === "href"` / other): allows `#...` fragments, safe
 *   root-relative `/...` paths, and `https:`, `http:`, `mailto:` URLs, blocking
 *   `//evil`, `javascript:`, `data:`, `irc:`, `xmpp:`, and control characters.
 */
export function markdownUrlTransform(url: string, key = "href"): string {
  const trimmed = url.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return "";
  if (key === "src") {
    return isSafeRootRelativePath(trimmed) ? trimmed : "";
  }
  if (trimmed.startsWith("#")) return trimmed;
  if (isSafeRootRelativePath(trimmed)) return trimmed;
  if (trimmed.startsWith("//") || trimmed.startsWith("\\")) return "";
  try {
    const parsed = new URL(trimmed);
    if (ALLOWED_HREF_PROTOCOLS.has(parsed.protocol)) {
      return trimmed;
    }
  } catch {
    // Reject unrecognized or malformed URLs/schemes.
  }
  return "";
}

// Hoisting static element renderers avoids re-checking 14 inline JSX callbacks
// against react-markdown's `Components` union on every render/typecheck pass.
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
    <h2 className="mt-4 mb-1 text-base font-semibold text-slate-900" {...p}>
      {headingChildren}
    </h2>
  ),
  h3: ({ node: _n, children: headingChildren, ...p }) => (
    <h3 className="mt-4 mb-1 text-sm font-semibold text-slate-900" {...p}>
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
  a: ({ node: _n, href, children: linkChildren, ...p }) => {
    if (!href) {
      return <span>{linkChildren}</span>;
    }
    return (
      <a
        className="link underline decoration-accent-700/60 underline-offset-2"
        target="_blank"
        rel="noopener noreferrer"
        {...p}
        href={shortSignupHref(href)}
      >
        {linkChildren}
      </a>
    );
  },
  // Inserted images (e.g. uploaded landing-page art at /api/images/<id>). Constrained,
  // rounded, and lazy so a large image never blows out the column.
  img: ({ node: _n, alt, src, ...p }) => {
    if (!src) return null;
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        className="my-3 h-auto max-w-full rounded-lg border border-slate-200"
        alt={alt ?? ""}
        loading="lazy"
        src={src}
        {...p}
      />
    );
  },
  blockquote: ({ node: _n, ...p }) => (
    <blockquote
      className="my-2 border-s-2 border-slate-200 ps-3 text-slate-600"
      {...p}
    />
  ),
};

/**
 * Shared ReactMarkdown component map used by both `<Markdown>` (client) and
 * `<ServerMarkdown>` (RSC). Intentionally has no `"use client"` directive so
 * server-rendered markdown pages ship 0 bytes of markdown client JS.
 */
export function buildMarkdownComponents({
  signedInLinks,
}: {
  signedInLinks?: SignedInLinkMap;
} = {}): Components {
  if (!signedInLinks) return STATIC_MARKDOWN_COMPONENTS;
  // Present legacy CMS links consistently without altering stored document evidence.
  const linkRenderer: NonNullable<Components["a"]> = ({
    node: _n,
    href,
    children: linkChildren,
    ...p
  }) => {
    if (!href) {
      return <span>{linkChildren}</span>;
    }
    const replacement = resolveSignedInLink(href, signedInLinks);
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
        href={shortSignupHref(href)}
      >
        {linkChildren}
      </a>
    );
  };

  return {
    ...STATIC_MARKDOWN_COMPONENTS,
    a: linkRenderer,
  };
}
