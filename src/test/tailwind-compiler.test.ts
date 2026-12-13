import { describe, expect, it } from "vitest";
import { getCachedTailwindCompiler } from "./tailwind-compiler";

describe("getCachedTailwindCompiler", () => {
  it("reuses identical compiler promises and separates distinct options without key collisions", async () => {
    const css = "@tailwind utilities;";
    const a1 = getCachedTailwindCompiler(css);
    const a2 = getCachedTailwindCompiler(css);
    expect(a1).toBe(a2);

    const withFrom = getCachedTailwindCompiler(css, { from: "a.css" });
    const withOtherFrom = getCachedTailwindCompiler(css, { from: "b.css" });
    expect(withFrom).not.toBe(a1);
    expect(withOtherFrom).not.toBe(withFrom);

    const withPolyfills = getCachedTailwindCompiler(css, {
      polyfills: 0,
    });
    expect(withPolyfills).not.toBe(a1);

    // Delimiter-collision resistance: base="x::y", css="z" vs base="x", css="y::z"
    const delim1 = getCachedTailwindCompiler("@tailwind utilities; /* z */", {
      base: "x::y",
    });
    const delim2 = getCachedTailwindCompiler(
      "y::@tailwind utilities; /* z */",
      { base: "x" },
    );
    expect(delim1).not.toBe(delim2);

    // Callback options bypass the cache so closures never collide.
    const loadStylesheet = async (id: string, base: string) => ({
      path: id,
      base,
      content: "",
    });
    const withLoader1 = getCachedTailwindCompiler(css, { loadStylesheet });
    const withLoader2 = getCachedTailwindCompiler(css, { loadStylesheet });
    expect(withLoader1).not.toBe(withLoader2);

    const [c1, c2] = await Promise.all([a1, withFrom]);
    expect(c1.build(["flex"])).toContain("display: flex");
    expect(c2.build(["flex"])).toContain("display: flex");
  });
});
