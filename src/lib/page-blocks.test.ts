import { describe, expect, it } from "vitest";
import {
  isSafeBlockHref,
  isSafeImageId,
  layoutSchema,
  pickLocalized,
  resolveLocalized,
} from "./page-blocks";

describe("localized block text", () => {
  it.each<{
    map: Record<string, string> | undefined;
    locale: string;
    value: string;
    chosen: string | undefined;
  }>([
    {
      map: { en: "English", zh: "中文" },
      locale: "zh",
      value: "中文",
      chosen: "zh",
    },
    {
      map: { fr: "Français", en: "English" },
      locale: "zh",
      value: "English",
      chosen: "en",
    },
    {
      map: { fr: "Français", de: "Deutsch" },
      locale: "zh",
      value: "Français",
      chosen: "fr",
    },
    { map: { en: "English", zh: "" }, locale: "zh", value: "", chosen: "zh" },
    { map: { fr: "Français", en: "" }, locale: "zh", value: "", chosen: "en" },
    { map: { fr: "", de: "Deutsch" }, locale: "zh", value: "", chosen: "fr" },
    { map: {}, locale: "zh", value: "", chosen: undefined },
    { map: undefined, locale: "zh", value: "", chosen: undefined },
    {
      map: { "zh-Hant": "繁體中文", en: "English" },
      locale: "zh-Hant",
      value: "繁體中文",
      chosen: "zh-Hant",
    },
  ])(
    "retains the selected key for $locale/$chosen without changing text fallback",
    ({ map, locale, value, chosen }) => {
      expect(resolveLocalized(map, locale)).toEqual({ value, locale: chosen });
      expect(pickLocalized(map, locale)).toBe(value);
    },
  );
});

describe("page block validation hardening", () => {
  it("allows only root-relative paths and https/http/mailto URLs for button hrefs", () => {
    for (const valid of [
      "/tutee",
      "/p/about?x=1#top",
      "https://school.example.edu/info",
      "http://school.example.edu",
      "mailto:team@school.example.edu",
    ]) {
      expect(isSafeBlockHref(valid)).toBe(true);
    }
    for (const unsafe of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "//evil.example/phish",
      "/\\evil.example",
      "https://school.example.edu/\nHeader: injected",
      " /leading-space",
    ]) {
      expect(isSafeBlockHref(unsafe)).toBe(false);
      const parsed = layoutSchema.safeParse([
        {
          id: "b1",
          type: "BUTTONS",
          buttons: [{ label: { en: "Go" }, href: unsafe, style: "primary" }],
        },
      ]);
      expect(parsed.success).toBe(false);
    }
  });

  it("rejects path traversal and injection characters in imageId", () => {
    expect(isSafeImageId("clx123_abc-9")).toBe(true);
    for (const bad of ["../admin/secret", "id?x=1", "id#frag", "a/b", "a".repeat(65)]) {
      expect(isSafeImageId(bad)).toBe(false);
      expect(
        layoutSchema.safeParse([{ id: "i1", type: "IMAGE", imageId: bad }]).success,
      ).toBe(false);
    }
  });

  it("bounds localized entry counts and column leaf counts", () => {
    const tooManyLocales = Object.fromEntries(
      Array.from({ length: 51 }, (_, i) => [`l${i}`, "v"]),
    );
    expect(
      layoutSchema.safeParse([
        { id: "r1", type: "RICH_TEXT", text: tooManyLocales },
      ]).success,
    ).toBe(false);

    const tooManyLeaves = Array.from({ length: 21 }, (_, i) => ({
      id: `leaf-${i}`,
      type: "RICH_TEXT" as const,
      text: { en: "hi" },
    }));
    expect(
      layoutSchema.safeParse([
        { id: "c1", type: "COLUMNS", columns: [tooManyLeaves] },
      ]).success,
    ).toBe(false);
  });
});
