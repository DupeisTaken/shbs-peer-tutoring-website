import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { compile } from "tailwindcss";

type TailwindCompiler = Awaited<ReturnType<typeof compile>>;

const compilerCache = new Map<string, Promise<TailwindCompiler>>();

/**
 * Returns a cached Tailwind v4 compiler for the given CSS source so tests
 * do not re-parse `@theme` / `@tailwind utilities` on every test or `it.each` case.
 */
export function getCachedTailwindCompiler(
  css: string,
  options?: Parameters<typeof compile>[1],
): Promise<TailwindCompiler> {
  const cacheKey = `${options?.base ?? ""}::${css}`;
  let pending = compilerCache.get(cacheKey);
  if (!pending) {
    pending = compile(css, options);
    compilerCache.set(cacheKey, pending);
  }
  return pending;
}

const globalsCompilerCache = new Map<string, Promise<TailwindCompiler>>();

/**
 * Compiles `src/styles/globals.css` once per process with `@import "tailwindcss"`
 * resolved against the workspace's `tailwindcss/theme.css`.
 */
export function getGlobalsTailwindCompiler(): Promise<TailwindCompiler> {
  const key = "globals";
  let pending = globalsCompilerCache.get(key);
  if (!pending) {
    pending = (async () => {
      const globalsCss = await readFile(
        resolve(process.cwd(), "src/styles/globals.css"),
        "utf8",
      );
      const themeCss = await readFile(
        resolve(process.cwd(), "node_modules/tailwindcss/theme.css"),
        "utf8",
      );
      return compile(
        globalsCss.replace(
          '@import "tailwindcss";',
          `${themeCss}\n@tailwind utilities;`,
        ),
      );
    })();
    globalsCompilerCache.set(key, pending);
  }
  return pending;
}
