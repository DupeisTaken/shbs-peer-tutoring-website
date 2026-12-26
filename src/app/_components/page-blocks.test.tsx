// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { PageBlocks } from "./page-blocks";
import type { Block } from "~/lib/page-blocks";

afterEach(cleanup);

function language(element: Element) {
  return element.closest("[lang]")?.getAttribute("lang");
}

it("marks each rich-text field independently in a Chinese interface, including column leaves", () => {
  const blocks: Block[] = [
    { id: "en", type: "RICH_TEXT", text: { en: "English body" } },
    {
      id: "zh",
      type: "RICH_TEXT",
      text: { en: "Unselected English", zh: "中文正文" },
    },
    {
      id: "columns",
      type: "COLUMNS",
      columns: [
        [
          {
            id: "column-en",
            type: "RICH_TEXT",
            text: { en: "English column" },
          },
          { id: "column-zh", type: "RICH_TEXT", text: { zh: "中文分栏" } },
          {
            id: "column-first",
            type: "RICH_TEXT",
            text: { fr: "Colonne française" },
          },
        ],
      ],
    },
    {
      id: "empty",
      type: "RICH_TEXT",
      text: { zh: "", en: "Suppressed English" },
    },
  ];
  render(
    <div lang="zh">
      <PageBlocks blocks={blocks} locale="zh" />
      <p>界面文字</p>
    </div>,
  );
  for (const [text, locale] of [
    ["English body", "en"],
    ["中文正文", "zh"],
    ["English column", "en"],
    ["中文分栏", "zh"],
    ["Colonne française", "fr"],
    ["界面文字", "zh"],
  ]) {
    expect(language(screen.getByText(text!))).toBe(locale);
  }
  expect(screen.queryByText("Suppressed English")).toBeNull();
  expect(screen.queryByText("Unselected English")).toBeNull();
});

it("uses each image caption/alt and button label's own language at both block levels", () => {
  const leaves: Block[] = [
    {
      id: "image-en",
      type: "IMAGE",
      imageId: "synthetic-en",
      caption: { en: "English image" },
    },
    {
      id: "image-zh",
      type: "IMAGE",
      imageId: "synthetic-zh",
      caption: { en: "English", zh: "中文图片" },
    },
    {
      id: "decorative",
      type: "IMAGE",
      imageId: "synthetic-decoration",
      caption: { zh: "", en: "Suppressed caption" },
    },
    {
      id: "buttons",
      type: "BUTTONS",
      buttons: [
        {
          label: { en: "Request help" },
          href: "/tutee-signup?source=synthetic#form",
          style: "primary",
        },
        {
          label: { zh: "学校网站" },
          href: "https://school.example.test/",
          style: "secondary",
        },
      ],
    },
  ];
  const columnLeaves = leaves.filter(
    (block) => block.type === "IMAGE" || block.type === "BUTTONS",
  );
  render(
    <div lang="zh">
      <PageBlocks
        blocks={[
          ...leaves,
          { id: "columns", type: "COLUMNS", columns: [columnLeaves] },
        ]}
        locale="zh"
      />
    </div>,
  );
  for (const [name, locale] of [
    ["English image", "en"],
    ["中文图片", "zh"],
  ] as const) {
    const images = screen.getAllByRole("img", { name });
    const captions = screen.getAllByText(name);
    expect(images).toHaveLength(2);
    expect(captions).toHaveLength(2);
    for (const image of images) expect(language(image)).toBe(locale);
    for (const caption of captions) {
      expect(caption.tagName).toBe("FIGCAPTION");
      expect(language(caption)).toBe(locale);
    }
  }
  const decorativeImages = screen.getAllByAltText("");
  expect(decorativeImages).toHaveLength(2);
  for (const image of decorativeImages) {
    expect(image.closest("figure")?.hasAttribute("lang")).toBe(false);
    expect(language(image)).toBe("zh");
  }
  const requestLinks = screen.getAllByRole("link", { name: "Request help" });
  expect(requestLinks).toHaveLength(2);
  for (const link of requestLinks) {
    expect(link.getAttribute("lang")).toBe("en");
    expect(link.getAttribute("href")).toBe("/tutee?source=synthetic#form");
  }
  const schoolLinks = screen.getAllByRole("link", { name: "学校网站" });
  expect(schoolLinks).toHaveLength(2);
  for (const link of schoolLinks) {
    expect(link.getAttribute("lang")).toBe("zh");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  }
});

it("preserves Markdown heading, link and sanitation behavior under a fallback language", () => {
  const { container } = render(
    <PageBlocks
      locale="zh"
      blocks={[
        {
          id: "markdown",
          type: "RICH_TEXT",
          text: {
            en: "# English heading\n\n[Request help](/tutee-signup?source=synthetic#form)\n\n<script>window.synthetic = true</script>\n\n[Unsafe](javascript:alert(1))",
          },
        },
      ]}
    />,
  );
  expect(
    language(
      screen.getByRole("heading", { level: 2, name: "English heading" }),
    ),
  ).toBe("en");
  expect(
    screen.getByRole("link", { name: "Request help" }).getAttribute("href"),
  ).toBe("/tutee?source=synthetic#form");
  expect(container.querySelector("script")).toBeNull();
  expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
});

it("replaces matching public signup buttons and markdown links for signed-in roles", () => {
  render(
    <div lang="en">
      <PageBlocks
        locale="en"
        signedInLinks={{
          byPath: {
            "/tutor": { href: "/dashboard", label: "Enter Tutor Page" },
            "/tutee": { href: "/student", label: "Enter Tutee Page" },
            "/crew": { href: "/patrol", label: "Enter Crew Page" },
          },
        }}
        blocks={[
          {
            id: "btns",
            type: "BUTTONS",
            buttons: [
              { label: { en: "Get tutoring" }, href: "/tutee", style: "primary" },
              {
                label: { en: "Become a tutor" },
                href: "/tutor-signup",
                style: "secondary",
              },
              {
                label: { en: "Join the crew" },
                href: "/crew",
                style: "secondary",
              },
              {
                label: { en: "Register code" },
                href: "/register",
                style: "secondary",
              },
            ],
          },
          {
            id: "md",
            type: "RICH_TEXT",
            text: { en: "Click [Become a tutor](/tutor) to continue." },
          },
        ]}
      />
    </div>,
  );
  expect(
    screen.getByRole("link", { name: "Enter Tutee Page" }).getAttribute("href"),
  ).toBe("/student");
  const tutorLinks = screen.getAllByRole("link", { name: "Enter Tutor Page" });
  expect(tutorLinks).toHaveLength(2);
  for (const link of tutorLinks) {
    expect(link.getAttribute("href")).toBe("/dashboard");
  }
  expect(
    screen.getByRole("link", { name: "Enter Crew Page" }).getAttribute("href"),
  ).toBe("/patrol");
  expect(
    screen.getByRole("link", { name: "Register code" }).getAttribute("href"),
  ).toBe("/register");
});

it("drops unsafe button hrefs and unsafe imageIds at render time in both top-level blocks and columns", () => {
  const { container } = render(
    <PageBlocks
      locale="en"
      blocks={[
        {
          id: "unsafe-buttons",
          type: "BUTTONS",
          buttons: [
            { label: { en: "JS link" }, href: "javascript:alert(1)", style: "primary" },
            { label: { en: "Data link" }, href: "data:text/html,<script>", style: "secondary" },
            { label: { en: "Protocol-relative" }, href: "//evil.example/phish", style: "secondary" },
            { label: { en: "Backslash path" }, href: "/\\evil.example", style: "secondary" },
            { label: { en: "Safe link" }, href: "/about", style: "primary" },
          ],
        },
        {
          id: "unsafe-image",
          type: "IMAGE",
          imageId: "../secret?x=1",
          caption: { en: "Traversal image" },
        },
        {
          id: "unsafe-cols",
          type: "COLUMNS",
          columns: [
            [
              {
                id: "col-unsafe-img",
                type: "IMAGE",
                imageId: "nested/path",
                caption: { en: "Column traversal image" },
              },
              {
                id: "col-unsafe-btn",
                type: "BUTTONS",
                buttons: [
                  { label: { en: "Col JS" }, href: "javascript:void(0)", style: "primary" },
                ],
              },
              {
                id: "col-safe-img",
                type: "IMAGE",
                imageId: "valid_image-123",
                caption: { en: "Valid column image" },
              },
            ],
          ],
        },
      ]}
    />,
  );
  expect(screen.queryByRole("link", { name: "JS link" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Data link" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Protocol-relative" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Backslash path" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Col JS" })).toBeNull();
  expect(screen.getByRole("link", { name: "Safe link" }).getAttribute("href")).toBe("/about");
  expect(screen.queryByAltText("Traversal image")).toBeNull();
  expect(screen.queryByAltText("Column traversal image")).toBeNull();
  const validImg = screen.getByRole("img", { name: "Valid column image" });
  expect(validImg.getAttribute("src")).toBe("/api/images/valid_image-123");
  expect(container.querySelectorAll("img")).toHaveLength(1);
});

it("lazy-loads below-the-fold CMS images while keeping a leading first-visible custom-page image eager", () => {
  // 1. Custom page starting with an IMAGE block: first image is eager + high priority, second is lazy.
  const firstRun = render(
    <PageBlocks
      locale="en"
      blocks={[
        { id: "empty-rt", type: "RICH_TEXT", text: { en: "   " } },
        {
          id: "hero-img",
          type: "IMAGE",
          imageId: "lead-img",
          caption: { en: "Lead image" },
        },
        {
          id: "lower-img",
          type: "IMAGE",
          imageId: "below-img",
          caption: { en: "Below-the-fold image" },
        },
        {
          id: "cols",
          type: "COLUMNS",
          columns: [
            [
              {
                id: "col-img",
                type: "IMAGE",
                imageId: "column-img",
                caption: { en: "Column image" },
              },
            ],
          ],
        },
      ]}
    />,
  );
  const lead = screen.getByRole("img", { name: "Lead image" });
  expect(lead.getAttribute("loading")).toBeNull();
  expect(lead.getAttribute("decoding")).toBe("async");
  expect(lead.getAttribute("fetchpriority")).toBe("high");

  const below = screen.getByRole("img", { name: "Below-the-fold image" });
  expect(below.getAttribute("loading")).toBe("lazy");
  expect(below.getAttribute("decoding")).toBe("async");
  expect(below.getAttribute("fetchpriority")).toBeNull();

  const colImg = screen.getByRole("img", { name: "Column image" });
  expect(colImg.getAttribute("loading")).toBe("lazy");
  expect(colImg.getAttribute("decoding")).toBe("async");
  firstRun.unmount();

  // 2. Custom page starting with text: all following images are lazy.
  render(
    <PageBlocks
      locale="en"
      blocks={[
        { id: "intro", type: "RICH_TEXT", text: { en: "Intro paragraph" } },
        {
          id: "after-text",
          type: "IMAGE",
          imageId: "second-img",
          caption: { en: "After text image" },
        },
      ]}
    />,
  );
  const afterText = screen.getByRole("img", { name: "After text image" });
  expect(afterText.getAttribute("loading")).toBe("lazy");
  expect(afterText.getAttribute("decoding")).toBe("async");
  expect(afterText.getAttribute("fetchpriority")).toBeNull();
});
