"use client";

import ReactMarkdown from "react-markdown";
import type { SignedInLinkMap } from "~/lib/signed-in-landing-links";
import { buildMarkdownComponents } from "./markdown-components";

/**
 * Render trusted markdown (the admin-edited policy documents) with the app's typography.
 * Pages own their H1; embedded document titles start at H2.
 * CommonMark only — no raw HTML is rendered, so it's safe even though the source is editable.
 */
export function Markdown({
  children,
  signedInLinks,
}: {
  children: string;
  signedInLinks?: SignedInLinkMap;
}) {
  return (
    <ReactMarkdown components={buildMarkdownComponents({ signedInLinks })}>
      {children}
    </ReactMarkdown>
  );
}
