/** Strictly enumerated presentation-only query parameters (table sorting,
 * pagination, free-text search filters). Any semantic navigation, tab, entity,
 * or unknown parameter MUST stay outside this set so global gates fail closed
 * and refresh on meaningful state transitions. */
export const PRESENTATION_ONLY_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "sort",
  "sortKey",
  "sortDir",
  "dir",
  "order",
  "page",
  "cursor",
  "pageSize",
  "q",
  "search",
  "query",
  "filter",
]);

function sameParamValues(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Returns true ONLY when every added, removed, or modified query parameter
 * belongs strictly to `PRESENTATION_ONLY_QUERY_PARAMS`. Identical query strings
 * or any change to a semantic/unknown parameter (e.g. `view`, `panel`, `tab`,
 * `request`, `status`) returns false so the gate refreshes normally. */
export function hasOnlyPresentationQueryChanges(
  previousSearch: string,
  nextSearch: string,
): boolean {
  if (previousSearch === nextSearch) return false;
  const prev = new URLSearchParams(previousSearch);
  const next = new URLSearchParams(nextSearch);
  const keys = new Set<string>();
  for (const key of prev.keys()) keys.add(key);
  for (const key of next.keys()) keys.add(key);
  let sawChange = false;
  for (const key of keys) {
    if (!sameParamValues(prev.getAll(key), next.getAll(key))) {
      sawChange = true;
      if (!PRESENTATION_ONLY_QUERY_PARAMS.has(key)) return false;
    }
  }
  return sawChange;
}
