/** @param {string} source */
export function countLines(source) {
  if (source.length === 0) return 0;
  return source.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

/** @param {unknown} value */
function isPlainObject(value) {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** @param {unknown} value */
function isPositiveSafeInt(value) {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 1
  );
}

/** @param {unknown} value */
function isCanonicalRelativePath(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (
    value.includes("\\") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    /^[a-zA-Z]:/.test(value)
  ) {
    return false;
  }
  const parts = value.split("/");
  return parts.every(
    (part) => part.length > 0 && part !== "." && part !== "..",
  );
}

/**
 * Validate a size-budget configuration strictly before any comparison or write.
 * @param {unknown} budget
 * @returns {{
 *   maxLines: number;
 *   declarativeDataFiles: string[];
 *   legacyCeilings: Record<string, number>;
 * }}
 */
export function validateSizeBudget(budget) {
  if (!isPlainObject(budget)) {
    throw new Error(
      "Invalid architecture size budget: root value must be a plain object.",
    );
  }
  if (!isPositiveSafeInt(budget.maxLines)) {
    throw new Error(
      `Invalid architecture size budget: maxLines must be a positive safe integer (got ${String(budget.maxLines)}).`,
    );
  }
  const maxLines = budget.maxLines;

  const rawDeclarative =
    budget.declarativeDataFiles === undefined
      ? []
      : budget.declarativeDataFiles;
  if (!Array.isArray(rawDeclarative)) {
    throw new Error(
      "Invalid architecture size budget: declarativeDataFiles must be an array of canonical relative paths.",
    );
  }
  /** @type {Set<string>} */
  const declarativeSet = new Set();
  for (const entry of rawDeclarative) {
    if (!isCanonicalRelativePath(entry)) {
      throw new Error(
        `Invalid architecture size budget: declarativeDataFiles contains invalid path ${JSON.stringify(entry)}.`,
      );
    }
    if (declarativeSet.has(entry)) {
      throw new Error(
        `Invalid architecture size budget: duplicate declarativeDataFiles entry "${entry}".`,
      );
    }
    declarativeSet.add(entry);
  }

  const rawLegacy =
    budget.legacyCeilings === undefined ? {} : budget.legacyCeilings;
  if (!isPlainObject(rawLegacy)) {
    throw new Error(
      "Invalid architecture size budget: legacyCeilings must be a plain object mapping paths to positive safe integers.",
    );
  }
  /** @type {Record<string, number>} */
  const legacyCeilings = Object.create(null);
  for (const file of Object.keys(rawLegacy)) {
    const ceiling = rawLegacy[file];
    if (!isCanonicalRelativePath(file)) {
      throw new Error(
        `Invalid architecture size budget: legacyCeilings contains invalid path ${JSON.stringify(file)}.`,
      );
    }
    if (!isPositiveSafeInt(ceiling)) {
      throw new Error(
        `Invalid architecture size budget: legacyCeilings["${file}"] must be a positive safe integer (got ${String(ceiling)}).`,
      );
    }
    if (ceiling <= maxLines) {
      throw new Error(
        `Invalid architecture size budget: legacyCeilings["${file}"] (${ceiling}) must exceed maxLines (${maxLines}).`,
      );
    }
    if (declarativeSet.has(file)) {
      throw new Error(
        `Invalid architecture size budget: "${file}" cannot appear in both declarativeDataFiles and legacyCeilings.`,
      );
    }
    legacyCeilings[file] = ceiling;
  }

  return {
    maxLines,
    declarativeDataFiles: [...declarativeSet],
    legacyCeilings,
  };
}

/**
 * Evaluate file sizes against the ratchet budget after strict validation.
 * @param {readonly string[]} files
 * @param {ReadonlyMap<string, number>} lineCounts
 * @param {unknown} rawBudget
 */
export function checkFileSizeBudget(files, lineCounts, rawBudget) {
  const { maxLines, declarativeDataFiles, legacyCeilings } =
    validateSizeBudget(rawBudget);
  const declarativeSet = new Set(declarativeDataFiles);
  const fileSet = new Set(files);

  /** @type {Array<{ kind: string; file: string; actual?: number; ceiling?: number; message: string }>} */
  const violations = [];

  for (const file of declarativeSet) {
    if (!fileSet.has(file)) {
      violations.push({
        kind: "stale-declarative-entry",
        file,
        message: `Declarative data file "${file}" no longer exists; remove it from scripts/architecture-size-budget.json.`,
      });
    }
  }

  for (const file of Object.keys(legacyCeilings)) {
    const ceiling = legacyCeilings[file];
    if (!fileSet.has(file)) {
      violations.push({
        kind: "stale-legacy-entry",
        file,
        ceiling,
        message: `Legacy size-budget entry "${file}" no longer exists; prune it from scripts/architecture-size-budget.json.`,
      });
      continue;
    }
    const actual = lineCounts.get(file) ?? 0;
    if (actual <= maxLines) {
      violations.push({
        kind: "retired-legacy-entry",
        file,
        actual,
        ceiling,
        message: `File "${file}" is now ${actual} lines (<= ${maxLines}); remove it from legacyCeilings in scripts/architecture-size-budget.json.`,
      });
    } else if (actual > ceiling) {
      violations.push({
        kind: "legacy-growth",
        file,
        actual,
        ceiling,
        message: `Grandfathered file "${file}" grew to ${actual} lines (budget ceiling: ${ceiling}). Extract cohesive sub-modules instead of expanding it.`,
      });
    }
  }

  for (const file of files) {
    if (declarativeSet.has(file) || Object.hasOwn(legacyCeilings, file)) {
      continue;
    }
    const actual = lineCounts.get(file) ?? 0;
    if (actual > maxLines) {
      violations.push({
        kind: "over-limit",
        file,
        actual,
        ceiling: maxLines,
        message: `File "${file}" is ${actual} lines (limit: ${maxLines}). Split into cohesive sub-modules.`,
      });
    }
  }

  return violations;
}
