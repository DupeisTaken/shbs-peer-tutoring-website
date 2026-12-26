// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown } from "./markdown";
import { ServerMarkdown, markdownUrlTransform } from "./server-markdown";

afterEach(() => {
  cleanup();
});

describe("markdownUrlTransform", () => {
  it("allows safe href protocols, fragments, and root-relative paths while blocking unsafe href schemes", () => {
    expect(markdownUrlTransform("#section-1", "href")).toBe("#section-1");
    expect(markdownUrlTransform("/tutee-signup", "href")).toBe("/tutee-signup");
    expect(markdownUrlTransform("https://school.example.edu/about", "href")).toBe(
      "https://school.example.edu/about",
    );
    expect(markdownUrlTransform("http://example.edu/docs", "href")).toBe(
      "http://example.edu/docs",
    );
    expect(markdownUrlTransform("mailto:help@school.example.edu", "href")).toBe(
      "mailto:help@school.example.edu",
    );

    for (const blocked of [
      "//evil.example/phish",
      "/\\evil.example/phish",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "irc://irc.example/chan",
      "xmpp:user@example.com",
      "vbscript:msgbox(1)",
      "https://school.example.edu/\nfoo",
    ]) {
      expect(markdownUrlTransform(blocked, "href"), blocked).toBe("");
    }
  });

  it("allows only safe root-relative paths for img src and blocks external hosts and schemes", () => {
    expect(markdownUrlTransform("/api/images/img_123", "src")).toBe(
      "/api/images/img_123",
    );
    expect(markdownUrlTransform("/images/banner.png", "src")).toBe(
      "/images/banner.png",
    );

    for (const blocked of [
      "https://evil.example/tracker.png",
      "http://evil.example/tracker.png",
      "//evil.example/tracker.png",
      "/\\evil.example/tracker.png",
      "data:image/svg+xml,<svg/>",
      "javascript:alert(1)",
      "irc://irc.example/img",
    ]) {
      expect(markdownUrlTransform(blocked, "src"), blocked).toBe("");
    }
  });
});

describe.each([
  ["Markdown", Markdown],
  ["ServerMarkdown", ServerMarkdown],
])("%s URL sanitization", (_name, Component) => {
  it("renders safe links/images and strips blocked hrefs and external images", () => {
    const md = [
      "[Safe](https://school.example.edu) [Hash](#top) [Rel](/about) [Mail](mailto:a@b.test)",
      "[ProtoRel](//evil.example) [Irc](irc://irc.example/x) [Xmpp](xmpp:a@b.test)",
      "![Local](/api/images/ok123)",
      "![External](https://evil.example/pixel.png)",
    ].join("\n\n");

    const { container } = render(<Component>{md}</Component>);
    const links = [...container.querySelectorAll("a")].map((el) =>
      el.getAttribute("href"),
    );
    expect(links).toEqual([
      "https://school.example.edu",
      "#top",
      "/about",
      "mailto:a@b.test",
    ]);

    const imgs = [...container.querySelectorAll("img")].map((el) =>
      el.getAttribute("src"),
    );
    expect(imgs).toEqual(["/api/images/ok123"]);
  });
});
