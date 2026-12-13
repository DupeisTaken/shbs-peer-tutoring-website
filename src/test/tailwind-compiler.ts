import { compile } from "tailwindcss";

type TailwindCompiler = Awaited<ReturnType<typeof compile>>;
type CompileOptions = Parameters<typeof compile>[1];

const compilerCache = new Map<string, Promise<TailwindCompiler>>();

function hasUncacheableOptions(options?: CompileOptions): boolean {
  if (!options) return false;
  return Boolean(options.loadModule ?? options.loadStylesheet);
}

/**
 * Returns a cached Tailwind v4 compiler for the given CSS source and serializable
 * compile options so tests do not re-parse `@theme` / `@tailwind utilities` on
 * every test or `it.each` case. Calls with custom loader/dependency callbacks
 * bypass the cache, and failed compilations are evicted rather than poisoned.
 */
export function getCachedTailwindCompiler(
  css: string,
  options?: CompileOptions,
): Promise<TailwindCompiler> {
  if (hasUncacheableOptions(options)) {
    return compile(css, options);
  }
  const cacheKey = JSON.stringify({
    base: options?.base ?? "",
    from: options?.from ?? "",
    polyfills: options?.polyfills ?? null,
    css,
  });
  let pending = compilerCache.get(cacheKey);
  if (!pending) {
    pending = compile(css, options);
    compilerCache.set(cacheKey, pending);
    void pending.catch(() => {
      if (compilerCache.get(cacheKey) === pending) {
        compilerCache.delete(cacheKey);
      }
    });
  }
  return pending;
}
