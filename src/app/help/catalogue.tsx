"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ChoiceButton, Button } from "~/app/_components/ui/button";
import { FilterToolbar, InlineNotice } from "~/app/_components/ui/patterns";
import type {
  HelpAudience,
  HelpCategory,
  HelpLocale,
} from "~/lib/help/types";
import { helpCopy } from "./copy";

export type HelpCatalogueEntry = {
  slug: string;
  audience: HelpAudience;
  category: HelpCategory;
  title: string;
  summary: string;
  stepCount: number;
};

type SearchIndexState = {
  scopeKey: string;
  status: "idle" | "loading" | "ready" | "error";
  index: Record<string, string> | null;
};

/** Only server-authorized, locale-projected slim card records arrive via SSR.
 * Full-text search metadata is fetched on demand from `/api/help/search-index`
 * on search focus or first input so `/help` SSR HTML stays lean while preserving
 * instant audience/category filtering and NFKC + locale-aware multi-term search. */
export function HelpCatalogue({
  articles,
  audienceTitles,
  locale,
}: {
  articles: HelpCatalogueEntry[];
  audienceTitles: Partial<Record<HelpAudience, string>>;
  locale: HelpLocale;
}) {
  const copy = helpCopy[locale];
  const id = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const skipNextFocusFetchRef = useRef(false);
  const [search, setSearch] = useState("");
  const [audience, setAudience] = useState<HelpAudience | "all">("all");
  const [category, setCategory] = useState<HelpCategory | "all">("all");
  // Scope key changes on locale switch or authorized article-set changes (sign-in/out/role change).
  const scopeKey = useMemo(
    () => `${locale}\0${articles.map((article) => article.slug).join(",")}`,
    [locale, articles],
  );
  const [indexState, setIndexState] = useState<SearchIndexState>({
    scopeKey,
    status: "idle",
    index: null,
  });
  // Persist the most recent server-confirmed allowed slug set for this SSR scope
  // across `session-identity-invalidated` resets and failed revalidations so
  // previously revoked guides never reappear when clearing filters.
  const [confirmedScope, setConfirmedScope] = useState<{
    scopeKey: string;
    slugs: ReadonlySet<string>;
  } | null>(null);
  const activeScopeKeyRef = useRef(scopeKey);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const inFlightScopeRef = useRef<string | null>(null);
  const searchRef = useRef(search);

  // Reset stored index and confirmed restriction state synchronously when scopeKey
  // transitions so returning to a prior scope (e.g. EN -> ZH -> EN) never resurrects
  // an aborted or obsolete state.
  let effectiveIndexState = indexState;
  if (indexState.scopeKey !== scopeKey) {
    effectiveIndexState = { scopeKey, status: "idle", index: null };
    setIndexState(effectiveIndexState);
  }
  let effectiveConfirmedSlugs: ReadonlySet<string> | null =
    confirmedScope?.scopeKey === scopeKey ? confirmedScope.slugs : null;
  if (confirmedScope !== null && confirmedScope.scopeKey !== scopeKey) {
    effectiveConfirmedSlugs = null;
    setConfirmedScope(null);
  }

  const abortPendingIndex = useCallback(() => {
    requestSeqRef.current += 1;
    inFlightScopeRef.current = null;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, []);

  const loadSearchIndex = useCallback(
    (force = false) => {
      if (typeof fetch !== "function") return;
      if (!force) {
        if (
          effectiveIndexState.status === "ready" ||
          effectiveIndexState.status === "loading" ||
          effectiveIndexState.status === "error" ||
          inFlightScopeRef.current === scopeKey
        ) {
          return;
        }
      } else {
        abortPendingIndex();
      }
      const requestScope = scopeKey;
      const requestLocale = locale;
      const seq = ++requestSeqRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      inFlightScopeRef.current = requestScope;
      setIndexState({
        scopeKey: requestScope,
        status: "loading",
        index: null,
      });
      void fetch(
        `/api/help/search-index?locale=${encodeURIComponent(requestLocale)}`,
        {
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal,
        },
      )
        .then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const payload = (await response.json()) as {
            locale?: unknown;
            index?: unknown;
          };
          if (
            payload.locale !== requestLocale ||
            !payload.index ||
            typeof payload.index !== "object" ||
            Array.isArray(payload.index)
          ) {
            throw new Error("Invalid search index payload");
          }
          const sanitized: Record<string, string> = {};
          for (const [slug, text] of Object.entries(
            payload.index as Record<string, unknown>,
          )) {
            if (typeof text === "string") sanitized[slug] = text;
          }
          if (
            seq !== requestSeqRef.current ||
            activeScopeKeyRef.current !== requestScope
          ) {
            return;
          }
          inFlightScopeRef.current = null;
          abortRef.current = null;
          setConfirmedScope({
            scopeKey: requestScope,
            slugs: new Set(Object.keys(sanitized)),
          });
          setIndexState({
            scopeKey: requestScope,
            status: "ready",
            index: sanitized,
          });
        })
        .catch(() => {
          if (
            seq !== requestSeqRef.current ||
            activeScopeKeyRef.current !== requestScope ||
            controller.signal.aborted
          ) {
            return;
          }
          inFlightScopeRef.current = null;
          abortRef.current = null;
          setIndexState({
            scopeKey: requestScope,
            status: "error",
            index: null,
          });
        });
    },
    [abortPendingIndex, effectiveIndexState.status, locale, scopeKey],
  );

  const loadSearchIndexRef = useRef(loadSearchIndex);
  useLayoutEffect(() => {
    searchRef.current = search;
    loadSearchIndexRef.current = loadSearchIndex;
  });

  // Abort any in-flight request when locale, authorized scope, or session identity changes,
  // and immediately re-query if the user already has active search text in the new scope.
  useEffect(() => {
    activeScopeKeyRef.current = scopeKey;
    abortPendingIndex();
    if (searchRef.current.trim() !== "") {
      loadSearchIndexRef.current(true);
    }
    const onAuthInvalidated = () => {
      abortPendingIndex();
      setIndexState({
        scopeKey: activeScopeKeyRef.current,
        status: "idle",
        index: null,
      });
    };
    window.addEventListener("session-identity-invalidated", onAuthInvalidated);
    return () => {
      window.removeEventListener(
        "session-identity-invalidated",
        onAuthInvalidated,
      );
      abortPendingIndex();
    };
  }, [scopeKey, abortPendingIndex]);

  const fullIndex =
    effectiveIndexState.status === "ready" ? effectiveIndexState.index : null;
  // Once a live authorized index arrives for this SSR scope, intersect ALL visible
  // cards, shortcuts, categories, and counts with its authoritative slug set — and
  // retain that restriction across auth-invalidation/failed-revalidation until a
  // fresh server confirmation arrives so revoked guides never reappear.
  const visibleArticles = useMemo(
    () =>
      effectiveConfirmedSlugs
        ? articles.filter((article) =>
            effectiveConfirmedSlugs.has(article.slug),
          )
        : articles,
    [articles, effectiveConfirmedSlugs],
  );
  const audiences = useMemo(
    () =>
      (Object.keys(audienceTitles) as HelpAudience[]).filter((item) =>
        effectiveConfirmedSlugs
          ? visibleArticles.some((article) => article.audience === item)
          : true,
      ),
    [audienceTitles, effectiveConfirmedSlugs, visibleArticles],
  );
  const categories = useMemo(
    () =>
      (Object.keys(copy.categoriesMap) as HelpCategory[]).filter((key) =>
        visibleArticles.some((article) => article.category === key),
      ),
    [copy.categoriesMap, visibleArticles],
  );
  const effectiveAudience =
    audience !== "all" && !audiences.includes(audience) ? "all" : audience;
  const effectiveCategory =
    category !== "all" && !categories.includes(category) ? "all" : category;
  const slimSearchMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const article of visibleArticles) {
      map.set(
        article.slug,
        `${article.title} ${article.summary}`
          .normalize("NFKC")
          .toLocaleLowerCase(locale),
      );
    }
    return map;
  }, [visibleArticles, locale]);
  const filtered = useMemo(() => {
    const terms = search
      .normalize("NFKC")
      .toLocaleLowerCase(locale)
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    return visibleArticles.filter((article) => {
      if (effectiveAudience !== "all" && article.audience !== effectiveAudience)
        return false;
      if (effectiveCategory !== "all" && article.category !== effectiveCategory)
        return false;
      if (terms.length === 0) return true;
      const haystack = fullIndex
        ? (fullIndex[article.slug] ?? "")
        : (slimSearchMap.get(article.slug) ?? "");
      return terms.every((term) => haystack.includes(term));
    });
  }, [
    visibleArticles,
    effectiveAudience,
    effectiveCategory,
    search,
    locale,
    fullIndex,
    slimSearchMap,
  ]);
  const reset = () => {
    setSearch("");
    setAudience("all");
    setCategory("all");
    if (searchInputRef.current) {
      skipNextFocusFetchRef.current = true;
      searchInputRef.current.focus();
      skipNextFocusFetchRef.current = false;
    }
  };
  const active = Boolean(
    search || effectiveAudience !== "all" || effectiveCategory !== "all",
  );

  return (
    <div className="space-y-6">
      <div className="card space-y-4 p-4 sm:p-5">
        <FilterToolbar
          label={copy.search}
          summary={
            <span role="status" aria-live="polite">
              {filtered.length} {copy.of} {visibleArticles.length} {copy.results}
            </span>
          }
          actions={
            active ? (
              <Button size="compact" onClick={reset}>
                {copy.reset}
              </Button>
            ) : undefined
          }
        >
          <div className="min-w-0 flex-1 basis-72">
            <label htmlFor={`${id}-search`} className="label">
              {copy.search}
            </label>
            <input
              ref={searchInputRef}
              id={`${id}-search`}
              type="search"
              value={search}
              onFocus={() => {
                if (skipNextFocusFetchRef.current) {
                  skipNextFocusFetchRef.current = false;
                  return;
                }
                loadSearchIndex(false);
              }}
              onChange={(event) => {
                const next = event.target.value;
                setSearch(next);
                if (next.trim()) loadSearchIndex(false);
              }}
              placeholder={copy.searchHint}
              className="input mt-1 w-full"
            />
          </div>
        </FilterToolbar>
        {effectiveIndexState.status === "loading" && search.trim() !== "" && (
          <p role="status" aria-live="polite" className="text-xs text-slate-600">
            {copy.searchIndexLoading}
          </p>
        )}
        {effectiveIndexState.status === "error" && (
          <InlineNotice
            tone="warning"
            announcement="alert"
            action={
              <Button size="compact" onClick={() => loadSearchIndex(true)}>
                {copy.searchIndexRetry}
              </Button>
            }
          >
            <p>{copy.searchIndexError}</p>
          </InlineNotice>
        )}
        <fieldset className="min-w-0 border-t border-slate-100 pt-3">
          <legend className="px-1 text-sm font-semibold text-slate-700">
            {copy.audience}
          </legend>
          <div className="flex flex-wrap gap-2">
            <ChoiceButton
              selected={effectiveAudience === "all"}
              onClick={() => setAudience("all")}
            >
              {copy.allAudiences}
            </ChoiceButton>
            {audiences.map((item) => (
              <ChoiceButton
                key={item}
                selected={effectiveAudience === item}
                onClick={() => setAudience(item)}
              >
                {audienceTitles[item]}
              </ChoiceButton>
            ))}
          </div>
        </fieldset>
        <div
          role="group"
          aria-label={copy.categories}
          className="flex flex-wrap gap-2 border-t border-slate-100 pt-4"
        >
          <ChoiceButton
            selected={effectiveCategory === "all"}
            onClick={() => setCategory("all")}
          >
            {copy.allCategories}
          </ChoiceButton>
          {categories.map((key) => (
            <ChoiceButton
              key={key}
              selected={effectiveCategory === key}
              onClick={() => setCategory(key)}
            >
              {copy.categoriesMap[key]}
            </ChoiceButton>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <section
          className="card p-6 text-center"
          aria-labelledby={`${id}-empty`}
        >
          <h2 id={`${id}-empty`} className="section-title">
            {copy.empty}
          </h2>
          <p className="mt-2 text-sm text-slate-600">{copy.emptyHelp}</p>
          <Button onClick={reset} className="mt-4">
            {copy.reset}
          </Button>
        </section>
      ) : (
        categories.map((key) => {
          const group = filtered.filter((article) => article.category === key);
          return group.length ? (
            <section
              key={key}
              aria-labelledby={`${id}-${key}`}
              className="space-y-3"
            >
              <div className="flex flex-wrap items-baseline gap-3">
                <h2 id={`${id}-${key}`} className="section-title">
                  {copy.categoriesMap[key]}
                </h2>
                <span className="text-sm text-slate-600">{group.length}</span>
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                {group.map((article) => (
                  <article
                    key={article.slug}
                    className="card focus-within:ring-accent-500 relative flex min-w-0 flex-col p-4 transition hover:border-slate-300 focus-within:ring-2 focus-within:ring-offset-2 sm:p-5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                      <span className="badge-slate">
                        {audienceTitles[article.audience]}
                      </span>
                      <span>
                        {article.stepCount} {copy.steps}
                      </span>
                    </div>
                    <h3 className="mt-3 text-base font-semibold text-slate-900">
                      <Link
                        prefetch={false}
                        href={`/help/${article.slug}`}
                        className="link after:absolute after:inset-0 focus-visible:outline-hidden"
                      >
                        {article.title}
                      </Link>
                    </h3>
                    <p className="mt-2 flex-1 text-sm leading-6 text-slate-600">
                      {article.summary}
                    </p>
                    <span
                      aria-hidden="true"
                      className="text-accent-700 mt-3 inline-flex items-center self-start text-sm font-medium"
                    >
                      {copy.open}{" "}
                      <span className="ms-2 inline-block rtl:rotate-180">
                        →
                      </span>
                    </span>
                  </article>
                ))}
              </div>
            </section>
          ) : null;
        })
      )}
    </div>
  );
}
