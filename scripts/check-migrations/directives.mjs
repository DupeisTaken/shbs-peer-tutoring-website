const ALLOW_COMMENT_RE =
  /^--\s*shbs-migration-allow(-file)?(?:\s*[\[(]([A-Za-z0-9_,\s]+)[\])])?\s*:\s*(\S.*)$/i;

/**
 * Backwards-compatible suppression aliases so existing migration comments
 * continue to work after rule generalizations.
 */
const RULE_SUPPRESSION_ALIASES = new Map([
  ["CONCURRENT_DDL_IN_MULTI_STATEMENT", ["CONCURRENT_INDEX_IN_MULTI_STATEMENT"]],
  ["INVALID_CONCURRENT_DROP_INDEX", ["NON_CONCURRENT_DROP_INDEX"]],
]);

/**
 * Parse an allow comment into null (not an allow comment) or
 * { scope: "file" | "statement", rules: Set<string> | null, reason: string }.
 * @param {string} commentText
 */
export function parseAllowComment(commentText) {
  const match = ALLOW_COMMENT_RE.exec(commentText.trim());
  if (!match) return null;
  const scope = match[1] ? "file" : "statement";
  const rulesRaw = match[2];
  const reason = match[3].trim();
  if (!reason) return null;
  const rules = rulesRaw
    ? new Set(
        rulesRaw
          .split(",")
          .map((r) => r.trim().toUpperCase())
          .filter(Boolean),
      )
    : null;
  return { scope, rules, reason };
}

/**
 * Check whether an array of allow directives suppresses a given rule (or any of
 * its backwards-compatible aliases).
 * @param {Array<{ rules: Set<string> | null, reason: string }>} allows
 * @param {string} rule
 */
export function isRuleAllowed(allows, rule) {
  const aliases = RULE_SUPPRESSION_ALIASES.get(rule) ?? [];
  return allows.some(
    (allow) =>
      allow.rules === null ||
      allow.rules.has(rule) ||
      aliases.some((alias) => allow.rules.has(alias)),
  );
}
