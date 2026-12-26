export type SearchablePerson = {
  englishName?: string | null;
  legacyName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  preferredName?: string | null;
  alternativeNames?: string | null;
};

export const normalizeSearchText = (value: string) =>
  value.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

/** Pre-normalize searchable strings for one independent person/member so
 * interactive filtering avoids repeated NFC normalization and regex work. */
export function buildPersonSearchTerms(
  person: SearchablePerson,
  identifiers: (string | null | undefined)[] = [],
): readonly string[] {
  const raw = [
    person.englishName,
    person.legacyName,
    person.firstName,
    person.lastName,
    person.preferredName,
    person.alternativeNames,
    [person.firstName, person.lastName].filter(Boolean).join(" "),
    [person.preferredName, person.lastName].filter(Boolean).join(" "),
    ...identifiers,
  ];
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (!value) continue;
    const normalized = normalizeSearchText(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    terms.push(normalized);
  }
  return terms;
}

export function matchesNormalizedSearchTerms(
  terms: readonly string[],
  normalizedNeedle: string,
): boolean {
  if (!normalizedNeedle) return true;
  for (const term of terms) {
    if (term.includes(normalizedNeedle)) return true;
  }
  return false;
}

/** Display preferences never remove saved identity from search. Include joined
 * forms for multiword queries, without guessing parts of unsplit legacy names. */
export function matchesPersonSearch(
  person: SearchablePerson,
  query: string,
  identifiers: (string | null | undefined)[] = [],
) {
  const needle = normalizeSearchText(query);
  if (!needle) return true;
  return [
    person.englishName,
    person.legacyName,
    person.firstName,
    person.lastName,
    person.preferredName,
    person.alternativeNames,
    [person.firstName, person.lastName].filter(Boolean).join(" "),
    [person.preferredName, person.lastName].filter(Boolean).join(" "),
    ...identifiers,
  ].some((value) => !!value && normalizeSearchText(value).includes(needle));
}
