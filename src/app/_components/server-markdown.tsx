import ReactMarkdown from "react-markdown";
import type { SignedInLinkMap } from "~/lib/signed-in-landing-links";
import {
  buildMarkdownComponents,
  markdownUrlTransform,
} from "./markdown-components";

export { markdownUrlTransform } from "./markdown-components";

/**
 * Server Component version of `<Markdown>`. Renders CommonMark on the server so
 * public and static SSR pages (`/`, `/p/[slug]`, `/about`, `/handbook`) ship
 * 0 bytes of `react-markdown` / `micromark` / `hast` to the browser.
 */
export function ServerMarkdown({
  children,
  signedInLinks,
}: {
  children: string;
  signedInLinks?: SignedInLinkMap;
}) {
  return (
    <ReactMarkdown
      urlTransform={markdownUrlTransform}
      components={buildMarkdownComponents({ signedInLinks })}
    >
      {children}
    </ReactMarkdown>
  );
}
