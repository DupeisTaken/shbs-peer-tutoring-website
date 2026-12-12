/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { LandingSections } from "./landing-sections";

afterEach(cleanup);

describe("LandingSections fallback lang attributes (#1060)", () => {
  it("applies lang to fallback inline and PAGE section titles/bodies while keeping draft badges in the UI locale", () => {
    render(
      <div lang="zh">
        <LandingSections
          sections={[
            {
              id: "inline-fallback",
              title: "English Inline Section",
              bodyNode: <p>English inline body</p>,
              lang: "en",
              openByDefault: false,
              mode: "INLINE",
              slug: null,
              draftLabel: "草稿",
            },
            {
              id: "page-fallback",
              title: "English Page Link",
              lang: "en",
              openByDefault: false,
              mode: "PAGE",
              slug: "english-page",
              draftLabel: "草稿",
            },
            {
              id: "inline-zh",
              title: "中文折叠项",
              bodyNode: <p>中文正文</p>,
              openByDefault: true,
              mode: "INLINE",
              slug: null,
            },
          ]}
        />
      </div>,
    );

    const fallbackTitle = screen.getByText("English Inline Section");
    expect(fallbackTitle.getAttribute("lang")).toBe("en");

    // Draft badge stays outside lang="en".
    const draftBadges = screen.getAllByText("草稿");
    expect(draftBadges).toHaveLength(2);
    for (const badge of draftBadges) {
      expect(badge.getAttribute("lang")).toBeNull();
      expect(badge.closest("[lang='en']")).toBeNull();
    }

    // Expand inline fallback section and verify body wrapper has lang="en".
    fireEvent.click(screen.getByRole("button", { name: /English Inline Section/ }));
    const fallbackBody = screen.getByText("English inline body");
    expect(fallbackBody.parentElement?.getAttribute("lang")).toBe("en");

    // PAGE fallback title has lang="en".
    const pageTitle = screen.getByText("English Page Link");
    expect(pageTitle.getAttribute("lang")).toBe("en");

    // Exact-locale section omits redundant lang attribute.
    const zhTitle = screen.getByText("中文折叠项");
    expect(zhTitle.getAttribute("lang")).toBeNull();
    const zhBody = screen.getByText("中文正文");
    expect(zhBody.parentElement?.getAttribute("lang")).toBeNull();
  });
});
