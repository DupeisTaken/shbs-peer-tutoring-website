import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  parse,
  TYPE,
  type MessageFormatElement,
} from "@formatjs/icu-messageformat-parser";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { translationMessageCompatibility } from "~/lib/translation-message-contract";
import { DEFAULT_LOCALE, LOCALES, type Locale } from "./config";

const REPO_ROOT = path.resolve(
  fileURLToPath(new URL("../..", import.meta.url)),
);
const MESSAGES_DIR = path.join(REPO_ROOT, "messages");
const SRC_ROOT = path.join(REPO_ROOT, "src");

const ICU_SYNTAX_RE = /[{}<>'#]/;
const ZERO_WIDTH_OR_BOM_RE = /[\u200B-\u200D\uFEFF]/;
const RAW_HTML_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/i;
const INFLECTED_EUROPEAN_LOCALES: readonly Locale[] = ["es", "fr", "de", "el"];
const PARENTHETICAL_PLURAL_RE = /\((?:s|es|en|n|r)\)/i;
const VALID_CLDR_PLURAL_SELECTOR_RE = /^(?:zero|one|two|few|many|other|=\d+)$/;

// Allowlisted technical acronyms, units, formats, and literal routes permitted in zh.json prose.
const ZH_ALLOWED_LATIN_TOKENS_RE =
  /\b(?:SHBS|CSV|QR|PDF|2FA|AP|IB|URL|HTML|JSON|UTF-8|UTC|ID|IDs|ISO|RFC|SMTP|TLS|DNS|TTL|OTP|API|UI|EN|ZH|MiB|KiB|GiB|MB|KB|GB|HH:MM|YYYY-MM-DD|P|EA|UA|S1|S2|G\d+|Markdown|Discord|Email)\b|(?:\/about|\.(?:json|csv|pdf|ics))\b/g;
const ZH_PARTIAL_ENGLISH_RE =
  /[A-Za-z]{2,}(?:\s+[A-Za-z]{2,})+|\b[A-Za-z][a-z]{3,}\b/;

// Explicit non-prose example, bilingual gloss, and schema literal keys in zh.json.
const ZH_PARTIAL_ENGLISH_ALLOWLIST = new Set<string>([
  "auth.register.step.email.placeholder", // you@school.edu
  "admin.registrationCodes.emailPlaceholder", // tutor@school.edu
  "admin.tutees.phName", // Emma Sun
  "admin.registrationCodes.labelPlaceholder", // Jane Doe
  "landing.intro", // 辅导伙伴（Tutor）与学习伙伴（Tutee）
  "localization.addLanguageName", // Français
  "emailPreferences.english", // English
  "courseGroups.importHelp", // name,level
  "identityUsername.preferredLatinHelp", // member
  "recovery.evidence.originRequired", // origin
]);

// Verified >=2-invariant keys in en.json whose callers branch separately for 0 and 1.
const ALWAYS_PLURAL_COUNT_KEYS = new Set<string>([
  "admin.summary.compareTitle", // compare view requires >=2 tutors
  "admin.rooms.sharedBadge", // shared badge shown only when >=2 rooms share a block
  "public.signup.help.multiSubjectAvailability", // multi-subject guidance shown only when >=2 subjects selected
  "tuteePortal.availability.multiSubjectHelp", // multi-subject guidance shown only when >=2 subjects
  "tuteePortal.availability.selectAtLeastForSubjects", // multi-subject validation shown only when >=2 subjects
  "unsubscribe.confirmSelected", // single category uses confirmCategory; >=2 uses confirmSelected
  "unsubscribe.successSelected", // single category uses successCategory; >=2 uses successSelected
  "unsubscribe.successSelectedRequired", // single category uses successCategoryRequired; >=2 uses successSelectedRequired
  "tutorUpcoming.grouped", // grouped block badge shown only when >=2 assignments share a slot
  "schoolHours.affectedPeople", // single person renders inline name; DisclosureSection requires people.size > 1
  "formValidation.selectAtLeastSlotsForSubjects", // multi-subject validation shown only when >=2 subjects
]);

const NON_PLURAL_S_WORDS = new Set<string>([
  "status",
  "progress",
  "access",
  "class",
  "less",
  "across",
  "previous",
  "excess",
  "address",
  "process",
  "business",
  "success",
  "this",
  "is",
  "was",
  "has",
  "does",
  "yes",
  "as",
  "plus",
  "minus",
  "versus",
]);

// ---------------------------------------------------------------------------
// RFC-8259 raw JSON duplicate-key scanner
// ---------------------------------------------------------------------------

type DuplicateKeyHit = { path: string; line: number };

function findDuplicateJsonKeys(raw: string): DuplicateKeyHit[] {
  const duplicates: DuplicateKeyHit[] = [];
  let pos = 0;
  let line = 1;
  const len = raw.length;

  function skipWs(): void {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x0a) {
        line += 1;
        pos += 1;
      } else if (ch === 0x20 || ch === 0x09 || ch === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  }

  function readString(): string {
    if (raw.charCodeAt(pos) !== 0x22) {
      throw new SyntaxError(`Expected '"' at line ${line}, pos ${pos}`);
    }
    const start = pos;
    pos += 1;
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x5c) {
        // Backslash escape
        pos += 2;
        continue;
      }
      if (ch === 0x22) {
        pos += 1;
        return JSON.parse(raw.slice(start, pos)) as string;
      }
      if (ch === 0x0a) {
        line += 1;
      }
      pos += 1;
    }
    throw new SyntaxError(`Unterminated string starting near line ${line}`);
  }

  function skipPrimitive(): void {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (
        ch === 0x2c ||
        ch === 0x7d ||
        ch === 0x5d ||
        ch === 0x20 ||
        ch === 0x09 ||
        ch === 0x0a ||
        ch === 0x0d
      ) {
        break;
      }
      pos += 1;
    }
  }

  function parseValue(prefix: string): void {
    skipWs();
    if (pos >= len) {
      throw new SyntaxError(`Unexpected end of JSON at line ${line}`);
    }
    const ch = raw.charCodeAt(pos);
    if (ch === 0x7b) {
      // '{'
      pos += 1;
      skipWs();
      const seen = new Set<string>();
      if (pos < len && raw.charCodeAt(pos) === 0x7d) {
        pos += 1;
        return;
      }
      while (pos < len) {
        skipWs();
        const keyLine = line;
        const key = readString();
        const fullPath = prefix ? `${prefix}.${key}` : key;
        if (seen.has(key)) {
          duplicates.push({ path: fullPath, line: keyLine });
        } else {
          seen.add(key);
        }
        skipWs();
        if (raw.charCodeAt(pos) !== 0x3a) {
          throw new SyntaxError(`Expected ':' at line ${line}`);
        }
        pos += 1;
        parseValue(fullPath);
        skipWs();
        const sep = raw.charCodeAt(pos);
        if (sep === 0x2c) {
          pos += 1;
          continue;
        }
        if (sep === 0x7d) {
          pos += 1;
          return;
        }
        throw new SyntaxError(`Expected ',' or '}' at line ${line}`);
      }
      throw new SyntaxError(`Unterminated object at line ${line}`);
    }
    if (ch === 0x5b) {
      // '['
      pos += 1;
      skipWs();
      if (pos < len && raw.charCodeAt(pos) === 0x5d) {
        pos += 1;
        return;
      }
      let idx = 0;
      while (pos < len) {
        parseValue(`${prefix}[${idx}]`);
        idx += 1;
        skipWs();
        const sep = raw.charCodeAt(pos);
        if (sep === 0x2c) {
          pos += 1;
          continue;
        }
        if (sep === 0x5d) {
          pos += 1;
          return;
        }
        throw new SyntaxError(`Expected ',' or ']' at line ${line}`);
      }
      throw new SyntaxError(`Unterminated array at line ${line}`);
    }
    if (ch === 0x22) {
      readString();
      return;
    }
    skipPrimitive();
  }

  // Allow leading UTF-8 BOM to be detected separately by Guard 1 rather than crashing the scanner.
  if (raw.charCodeAt(0) === 0xfeff) {
    pos = 1;
  }
  parseValue("");
  return duplicates;
}

// ---------------------------------------------------------------------------
// Single-pass catalog loading & ICU AST cache
// ---------------------------------------------------------------------------

type LoadedCatalog = {
  locale: Locale;
  raw: string;
  flat: Map<string, string>;
  branches: Set<string>;
  structureErrors: string[];
};

function loadCatalogStrict(locale: Locale): LoadedCatalog {
  const raw = readFileSync(path.join(MESSAGES_DIR, `${locale}.json`), "utf8");
  const parsed: unknown = JSON.parse(raw);
  const flat = new Map<string, string>();
  const branches = new Set<string>();
  const structureErrors: string[] = [];

  function walk(node: unknown, prefix: string): void {
    if (typeof node !== "object" || node === null || Array.isArray(node)) {
      structureErrors.push(
        `${locale}:${prefix || "<root>"} expected plain object, got ${
          Array.isArray(node) ? "array" : node === null ? "null" : typeof node
        }`,
      );
      return;
    }
    const entries = Object.entries(node as Record<string, unknown>);
    if (entries.length === 0) {
      structureErrors.push(
        `${locale}:${prefix || "<root>"} is an empty object {}`,
      );
      return;
    }
    if (prefix) branches.add(prefix);
    for (const [k, v] of entries) {
      const fullKey = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "string") {
        flat.set(fullKey, v);
      } else if (typeof v === "object" && v !== null && !Array.isArray(v)) {
        walk(v, fullKey);
      } else {
        structureErrors.push(
          `${locale}:${fullKey} must be a string leaf, got ${
            Array.isArray(v) ? "array" : v === null ? "null" : typeof v
          }`,
        );
      }
    }
  }

  walk(parsed, "");
  return { locale, raw, flat, branches, structureErrors };
}

const CATALOGS = new Map<Locale, LoadedCatalog>(
  LOCALES.map((locale) => [locale, loadCatalogStrict(locale)]),
);
const EN_CATALOG = CATALOGS.get(DEFAULT_LOCALE)!;
const EN_KEYS = [...EN_CATALOG.flat.keys()];

const AST_CACHE = new Map<string, MessageFormatElement[]>();
function parseCached(message: string): MessageFormatElement[] {
  let cached = AST_CACHE.get(message);
  if (!cached) {
    cached = ICU_SYNTAX_RE.test(message)
      ? parse(message)
      : [{ type: TYPE.literal, value: message }];
    AST_CACHE.set(message, cached);
  }
  return cached;
}

// ---------------------------------------------------------------------------
// ICU AST inspection helpers
// ---------------------------------------------------------------------------

type PluralSummary = {
  hasZero: boolean;
  hasOther: boolean;
  rendersCountInOther: boolean;
  invalidSelectors: string[];
};

type AstInspection = {
  swallowed: string[];
  selects: Map<string, string[]>;
  plurals: Map<string, PluralSummary>;
  plainArgs: Set<string>;
  tagPaths: string[];
  args: Set<string>;
  tags: Set<string>;
};

function astContains(
  nodes: readonly MessageFormatElement[],
  predicate: (node: MessageFormatElement) => boolean,
): boolean {
  for (const node of nodes) {
    if (predicate(node)) return true;
    if (node.type === TYPE.tag && astContains(node.children, predicate)) {
      return true;
    }
    if (
      (node.type === TYPE.select || node.type === TYPE.plural) &&
      Object.values(node.options).some((opt) =>
        astContains(opt.value, predicate),
      )
    ) {
      return true;
    }
  }
  return false;
}

function inspectIcuAst(nodes: readonly MessageFormatElement[]): AstInspection {
  const swallowed: string[] = [];
  const selects = new Map<string, string[]>();
  const plurals = new Map<string, PluralSummary>();
  const plainArgs = new Set<string>();
  const tagPathSet = new Set<string>();
  const args = new Set<string>();
  const tags = new Set<string>();

  function walk(
    list: readonly MessageFormatElement[],
    inPlural: boolean,
    tagStack: readonly string[],
  ): void {
    for (const node of list) {
      if (node.type === TYPE.literal) {
        if (/\{[A-Za-z_][A-Za-z0-9_]*\}/.test(node.value)) {
          swallowed.push(`placeholder:${node.value}`);
        }
        if (/<\/?[A-Za-z_][A-Za-z0-9_]*>/.test(node.value)) {
          swallowed.push(`tag:${node.value}`);
        }
        if (inPlural && node.value.includes("#")) {
          swallowed.push(`pound:${node.value}`);
        }
      } else if (node.type === TYPE.argument) {
        plainArgs.add(node.value);
        args.add(node.value);
      } else if (node.type === TYPE.tag) {
        tags.add(node.value);
        const nextStack = [...tagStack, node.value];
        tagPathSet.add(nextStack.join(">"));
        walk(node.children, inPlural, nextStack);
      } else if (node.type === TYPE.select) {
        args.add(node.value);
        const sortedKeys = Object.keys(node.options).sort();
        const existing = selects.get(node.value);
        if (!existing) {
          selects.set(node.value, sortedKeys);
        } else {
          selects.set(
            node.value,
            [...new Set([...existing, ...sortedKeys])].sort(),
          );
        }
        for (const option of Object.values(node.options)) {
          walk(option.value, inPlural, tagStack);
        }
      } else if (node.type === TYPE.plural) {
        args.add(node.value);
        const optKeys = Object.keys(node.options);
        const hasZero = optKeys.includes("=0") || optKeys.includes("zero");
        const otherNodes = node.options.other?.value ?? [];
        const rendersCountInOther = astContains(
          otherNodes,
          (el) =>
            el.type === TYPE.pound ||
            (el.type === TYPE.argument && el.value === node.value),
        );
        const prev = plurals.get(node.value) ?? {
          hasZero: false,
          hasOther: false,
          rendersCountInOther: false,
          invalidSelectors: [],
        };
        prev.hasZero = prev.hasZero || hasZero;
        prev.hasOther = prev.hasOther || Boolean(node.options.other);
        prev.rendersCountInOther =
          prev.rendersCountInOther || rendersCountInOther;
        for (const selector of optKeys) {
          if (!VALID_CLDR_PLURAL_SELECTOR_RE.test(selector)) {
            prev.invalidSelectors.push(selector);
          }
        }
        plurals.set(node.value, prev);
        for (const option of Object.values(node.options)) {
          walk(option.value, true, tagStack);
        }
      } else if (node.type !== TYPE.pound) {
        args.add(node.value);
      }
    }
  }

  walk(nodes, false, []);
  return {
    swallowed,
    selects,
    plurals,
    plainArgs,
    tagPaths: [...tagPathSet].sort(),
    args,
    tags,
  };
}

function renderPluralSample(
  nodes: readonly MessageFormatElement[],
  count: number,
): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === TYPE.literal) {
      out += node.value;
    } else if (node.type === TYPE.pound) {
      out += String(count);
    } else if (node.type === TYPE.tag) {
      out += renderPluralSample(node.children, count);
    } else if (node.type === TYPE.plural) {
      const exactKey = `=${count}`;
      const categoryKey =
        count === 0
          ? "zero"
          : count === 1
            ? "one"
            : count === 2
              ? "two"
              : "other";
      const chosen =
        node.options[exactKey] ??
        node.options[categoryKey] ??
        node.options.other;
      if (chosen) {
        out += renderPluralSample(chosen.value, count);
      }
    } else if (node.type === TYPE.select) {
      const chosen = node.options.other ?? Object.values(node.options)[0];
      if (chosen) {
        out += renderPluralSample(chosen.value, count);
      }
    } else {
      out += `{${node.value}}`;
    }
  }
  return out;
}

function collectLiteralText(
  nodes: readonly MessageFormatElement[],
  out: string[] = [],
): string[] {
  for (const node of nodes) {
    if (node.type === TYPE.literal) {
      out.push(node.value);
    } else if (node.type === TYPE.tag) {
      collectLiteralText(node.children, out);
    } else if (node.type === TYPE.select || node.type === TYPE.plural) {
      for (const option of Object.values(node.options)) {
        collectLiteralText(option.value, out);
      }
    }
  }
  return out;
}

const EN_INSPECTION = new Map<string, AstInspection>(
  EN_KEYS.map((key) => [
    key,
    inspectIcuAst(parseCached(EN_CATALOG.flat.get(key)!)),
  ]),
);

// ---------------------------------------------------------------------------
// Guard 1 — Raw JSON duplicate keys & strict structural schema
// ---------------------------------------------------------------------------

describe("Guard 1: raw JSON duplicate keys & strict catalog schema", () => {
  it("detects nested and unicode-escaped duplicate keys in raw JSON", () => {
    expect(findDuplicateJsonKeys('{"a":{"x":"1","x":"2"}}')).toEqual([
      { path: "a.x", line: 1 },
    ]);
    expect(findDuplicateJsonKeys('{"a":"1","\\u0061":"2"}')).toEqual([
      { path: "a", line: 1 },
    ]);
    expect(findDuplicateJsonKeys('{"a":{"x":"1"},"b":{"x":"2"}}')).toEqual([]);
  });

  it("has zero duplicate keys, zero structural defects, and clean string values across all 8 locales", () => {
    const duplicateViolations: string[] = [];
    const schemaViolations: string[] = [];
    const valueViolations: string[] = [];

    for (const locale of LOCALES) {
      const catalog = CATALOGS.get(locale)!;
      for (const hit of findDuplicateJsonKeys(catalog.raw)) {
        duplicateViolations.push(`${locale}:${hit.path} (line ${hit.line})`);
      }
      schemaViolations.push(...catalog.structureErrors);

      if (ZERO_WIDTH_OR_BOM_RE.test(catalog.raw)) {
        valueViolations.push(`${locale}:<raw> contains BOM or zero-width char`);
      }

      for (const [key, value] of catalog.flat) {
        if (value.trim().length === 0) {
          valueViolations.push(`${locale}:${key} is blank/whitespace-only`);
        }
        if (ZERO_WIDTH_OR_BOM_RE.test(value)) {
          valueViolations.push(`${locale}:${key} contains zero-width/BOM char`);
        }
        if (/\s$/.test(value)) {
          valueViolations.push(
            `${locale}:${key} has trailing whitespace (${JSON.stringify(value)})`,
          );
        }
        if (RAW_HTML_ENTITY_RE.test(value)) {
          valueViolations.push(
            `${locale}:${key} contains raw HTML entity (${JSON.stringify(value)})`,
          );
        }
      }
    }

    expect(
      duplicateViolations,
      "Duplicate JSON keys in messages/*.json",
    ).toEqual([]);
    expect(
      schemaViolations,
      "Non-string leaves, arrays, or empty objects in messages/*.json",
    ).toEqual([]);
    expect(
      valueViolations,
      "Blank values, BOM/zero-width chars, trailing whitespace, or HTML entities",
    ).toEqual([]);
  });

  it("maintains exact leaf key-set and branch-vs-leaf structure parity across all 8 locales", () => {
    const diffs: string[] = [];
    for (const locale of LOCALES) {
      if (locale === DEFAULT_LOCALE) continue;
      const catalog = CATALOGS.get(locale)!;

      for (const key of EN_KEYS) {
        if (!catalog.flat.has(key)) {
          diffs.push(`${locale}: missing leaf "${key}"`);
        }
      }
      for (const key of catalog.flat.keys()) {
        if (!EN_CATALOG.flat.has(key)) {
          diffs.push(`${locale}: extra leaf "${key}"`);
        }
      }
      for (const branch of EN_CATALOG.branches) {
        if (!catalog.branches.has(branch)) {
          diffs.push(`${locale}: missing branch "${branch}"`);
        }
      }
      for (const branch of catalog.branches) {
        if (!EN_CATALOG.branches.has(branch)) {
          diffs.push(`${locale}: extra branch "${branch}"`);
        }
      }
    }
    expect(diffs).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Guard 2 — ICU syntax validity, apostrophe-swallowing & AST structural parity
// ---------------------------------------------------------------------------

describe("Guard 2: ICU syntax, apostrophe-swallowing & AST structural parity", () => {
  it("catches apostrophe-swallowed placeholders, tags, and plural # markers", () => {
    expect(inspectIcuAst(parse("l'{item} d'un")).swallowed).toEqual([
      "placeholder:l{item} dun",
    ]);
    expect(inspectIcuAst(parse("Click '<link>' now")).swallowed).toEqual([
      "tag:Click <link> now",
    ]);
    expect(
      inspectIcuAst(parse("{count, plural, one {'# item'} other {# items}}"))
        .swallowed,
    ).toEqual(["pound:# item"]);
  });

  it("enforces valid ICU syntax, zero apostrophe swallowing, and full AST structural parity across all 8 locales", () => {
    const syntaxErrors: string[] = [];
    const swallowedErrors: string[] = [];
    const selectParityErrors: string[] = [];
    const pluralParityErrors: string[] = [];
    const tagTopologyErrors: string[] = [];
    const compatibilityErrors: string[] = [];

    for (const locale of LOCALES) {
      const catalog = CATALOGS.get(locale)!;
      for (const key of EN_KEYS) {
        const value = catalog.flat.get(key)!;
        let ast: MessageFormatElement[];
        try {
          ast = parseCached(value);
        } catch (error) {
          syntaxErrors.push(
            `${locale}:${key}: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }

        const info =
          locale === DEFAULT_LOCALE
            ? EN_INSPECTION.get(key)!
            : inspectIcuAst(ast);
        const enInfo = EN_INSPECTION.get(key)!;

        if (info.swallowed.length > 0) {
          swallowedErrors.push(
            `${locale}:${key} (${info.swallowed.join(", ")})`,
          );
        }

        // Rich-text tag nesting topology parity
        if (JSON.stringify(info.tagPaths) !== JSON.stringify(enInfo.tagPaths)) {
          tagTopologyErrors.push(
            `${locale}:${key} expected tags ${JSON.stringify(enInfo.tagPaths)}, got ${JSON.stringify(info.tagPaths)}`,
          );
        }

        // Identical select variables & option keys
        const enSelectNames = [...enInfo.selects.keys()].sort();
        const locSelectNames = [...info.selects.keys()].sort();
        if (JSON.stringify(locSelectNames) !== JSON.stringify(enSelectNames)) {
          selectParityErrors.push(
            `${locale}:${key} select vars ${JSON.stringify(locSelectNames)} != ${JSON.stringify(enSelectNames)}`,
          );
        } else {
          for (const selectVar of enSelectNames) {
            const enOpts = enInfo.selects.get(selectVar)!;
            const locOpts = info.selects.get(selectVar)!;
            if (JSON.stringify(locOpts) !== JSON.stringify(enOpts)) {
              selectParityErrors.push(
                `${locale}:${key}:${selectVar} select options ${JSON.stringify(locOpts)} != ${JSON.stringify(enOpts)}`,
              );
            }
          }
        }

        // CLDR plural selector validity, mandatory `other`, and non-empty rendered output
        for (const [arg, locPlural] of info.plurals) {
          if (!locPlural.hasOther) {
            pluralParityErrors.push(
              `${locale}:${key}:${arg} missing required "other" plural clause`,
            );
          }
          if (locPlural.invalidSelectors.length > 0) {
            pluralParityErrors.push(
              `${locale}:${key}:${arg} invalid plural selectors [${locPlural.invalidSelectors.join(", ")}]`,
            );
          }
        }
        if (info.plurals.size > 0) {
          for (const sampleCount of [0, 1, 2]) {
            if (renderPluralSample(ast, sampleCount).trim().length === 0) {
              pluralParityErrors.push(
                `${locale}:${key} renders empty string for count=${sampleCount}`,
              );
            }
          }
        }

        // Cross-locale =0 exact-branch & #/{var} count-rendering parity
        for (const [arg, enPlural] of enInfo.plurals) {
          const locPlural = info.plurals.get(arg);
          if (enPlural.hasZero && !locPlural?.hasZero) {
            pluralParityErrors.push(
              `${locale}:${key}:${arg} missing =0/zero branch defined in en`,
            );
          }
          const enRendersCount =
            enPlural.rendersCountInOther || enInfo.plainArgs.has(arg);
          const locRendersCount =
            (locPlural?.rendersCountInOther ?? false) ||
            info.plainArgs.has(arg);
          if (enRendersCount && !locRendersCount) {
            pluralParityErrors.push(
              `${locale}:${key}:${arg} drops count rendering (# or {${arg}})`,
            );
          }
        }

        if (locale !== DEFAULT_LOCALE) {
          const compat = translationMessageCompatibility(
            EN_CATALOG.flat.get(key)!,
            value,
          );
          if (!compat.compatible) {
            compatibilityErrors.push(
              `${locale}:${key} incompatible (${JSON.stringify(compat)})`,
            );
          }
        }
      }
    }

    expect(syntaxErrors, "Invalid ICU syntax").toEqual([]);
    expect(swallowedErrors, "Apostrophe-swallowed ICU tokens").toEqual([]);
    expect(selectParityErrors, "ICU select option-key mismatches").toEqual([]);
    expect(pluralParityErrors, "ICU plural structural mismatches").toEqual([]);
    expect(tagTopologyErrors, "Rich-text tag-nesting mismatches").toEqual([]);
    expect(
      compatibilityErrors,
      "translationMessageCompatibility failures",
    ).toEqual([]);
  });

  it("enforces inflected-locale (es, fr, de, el) plural parity and bans parenthetical plural markers", () => {
    const missingInflectedPlurals: string[] = [];
    const parentheticalPlurals: string[] = [];

    for (const locale of INFLECTED_EUROPEAN_LOCALES) {
      const catalog = CATALOGS.get(locale)!;
      for (const key of EN_KEYS) {
        const enInfo = EN_INSPECTION.get(key)!;
        if (enInfo.plurals.size === 0) continue;
        const locInfo = inspectIcuAst(parseCached(catalog.flat.get(key)!));
        for (const arg of enInfo.plurals.keys()) {
          if (!locInfo.plurals.has(arg)) {
            missingInflectedPlurals.push(`${locale}:${key}:${arg}`);
          }
        }
      }
    }

    for (const locale of [DEFAULT_LOCALE, ...INFLECTED_EUROPEAN_LOCALES]) {
      const catalog = CATALOGS.get(locale)!;
      for (const [key, value] of catalog.flat) {
        if (PARENTHETICAL_PLURAL_RE.test(value)) {
          parentheticalPlurals.push(
            `${locale}:${key} => ${JSON.stringify(value)}`,
          );
        }
      }
    }

    expect(
      missingInflectedPlurals,
      "Inflected European locales must preserve ICU plural clauses from en.json",
    ).toEqual([]);
    expect(
      parentheticalPlurals,
      "Parenthetical plural markers like (s)/(es)/(en)/(n)/(r) are banned",
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Guard 3 — ZH partial-English leakage, corner brackets & terminology guard
// ---------------------------------------------------------------------------

describe("Guard 3: zh.json partial-English leakage, punctuation & terminology", () => {
  it("prevents partial-English prose leakage in zh.json and rejects stale allowlist entries", () => {
    const zhCatalog = CATALOGS.get("zh")!;
    const observedEnglishHits = new Set<string>();
    const unexpectedHits: string[] = [];

    for (const [key, value] of zhCatalog.flat) {
      const literals = collectLiteralText(parseCached(value));
      const stripped = literals
        .join(" ")
        .replace(ZH_ALLOWED_LATIN_TOKENS_RE, " ");
      if (ZH_PARTIAL_ENGLISH_RE.test(stripped)) {
        observedEnglishHits.add(key);
        if (!ZH_PARTIAL_ENGLISH_ALLOWLIST.has(key)) {
          unexpectedHits.push(`${key} => ${JSON.stringify(value)}`);
        }
      }
    }

    const staleAllowlist = [...ZH_PARTIAL_ENGLISH_ALLOWLIST]
      .filter((key) => !observedEnglishHits.has(key))
      .sort();

    expect(
      unexpectedHits,
      "Unexpected untranslated English words inside messages/zh.json literal nodes",
    ).toEqual([]);
    expect(
      staleAllowlist,
      "Stale entries in ZH_PARTIAL_ENGLISH_ALLOWLIST should be removed",
    ).toEqual([]);
  });

  it("bans corner brackets, legacy card/cooldown/person wording, and halfwidth parentheses in zh.json", () => {
    const zhCatalog = CATALOGS.get("zh")!;
    const violations: string[] = [];

    for (const [key, value] of zhCatalog.flat) {
      if (/[「」]/.test(value)) {
        violations.push(`corner-bracket:${key} => ${JSON.stringify(value)}`);
      }
      if (/红卡|黄卡/.test(value)) {
        violations.push(`legacy-card-term:${key} => ${JSON.stringify(value)}`);
      }
      if (value.includes("冷却期")) {
        violations.push(`legacy-cooldown:${key} => ${JSON.stringify(value)}`);
      }
      if (/每位个人|位个人|两个个人/.test(value)) {
        violations.push(`awkward-person:${key} => ${JSON.stringify(value)}`);
      }
      if (/[()]/.test(value)) {
        violations.push(`halfwidth-paren:${key} => ${JSON.stringify(value)}`);
      }
    }

    expect(violations).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Guard 4 — EN unpluralized {count} noun guard
// ---------------------------------------------------------------------------

describe("Guard 4: en.json unpluralized {count} noun guard", () => {
  function hasUnpluralizedCountNoun(
    nodes: readonly MessageFormatElement[],
  ): boolean {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      if (node.type === TYPE.argument && node.value === "count") {
        const next = nodes[i + 1];
        if (next?.type === TYPE.literal) {
          // Ratio expressions like "{count} of {total, plural, ...}" pluralize {total}, not {count}.
          if (/^\s+of\b/i.test(next.value)) continue;
          const match =
            /^\s+(?:[A-Za-z-]+\s+){0,2}([A-Za-z]+s|people|children|entries|categories)\b/i.exec(
              next.value,
            );
          if (match?.[1] && !NON_PLURAL_S_WORDS.has(match[1].toLowerCase())) {
            return true;
          }
        }
      } else if (node.type === TYPE.tag) {
        if (hasUnpluralizedCountNoun(node.children)) return true;
      } else if (node.type === TYPE.select || node.type === TYPE.plural) {
        for (const option of Object.values(node.options)) {
          if (hasUnpluralizedCountNoun(option.value)) return true;
        }
      }
    }
    return false;
  }

  it("forbids unpluralized plain {count} + plural noun in en.json outside verified >=2-invariant keys", () => {
    const observed = new Set<string>();
    const unexpected: string[] = [];

    for (const [key, value] of EN_CATALOG.flat) {
      if (hasUnpluralizedCountNoun(parseCached(value))) {
        observed.add(key);
        if (!ALWAYS_PLURAL_COUNT_KEYS.has(key)) {
          unexpected.push(`${key} => ${JSON.stringify(value)}`);
        }
      }
    }

    const staleAllowlist = [...ALWAYS_PLURAL_COUNT_KEYS]
      .filter((key) => !observed.has(key))
      .sort();

    expect(
      unexpected,
      "Unpluralized {count} + plural noun in messages/en.json (use ICU {count, plural, one {...} other {...}})",
    ).toEqual([]);
    expect(
      staleAllowlist,
      "Stale entries in ALWAYS_PLURAL_COUNT_KEYS should be removed",
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Guard 5 — Repo-wide TypeScript AST code-to-catalog verification
// ---------------------------------------------------------------------------

function walkProductionTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkProductionTsFiles(full, out);
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)
    ) {
      const rel = path.relative(REPO_ROOT, full).replaceAll("\\", "/");
      if (!rel.startsWith("src/test/")) {
        out.push(full);
      }
    }
  }
  return out;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function extractStaticString(expr: ts.Expression): string | null {
  const unwrapped = unwrapExpression(expr);
  if (
    ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
  ) {
    return unwrapped.text;
  }
  return null;
}

function extractStaticKeys(expr: ts.Expression): string[] | null {
  const unwrapped = unwrapExpression(expr);
  if (
    ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
  ) {
    return [unwrapped.text];
  }
  if (ts.isConditionalExpression(unwrapped)) {
    const whenTrue = extractStaticKeys(unwrapped.whenTrue);
    const whenFalse = extractStaticKeys(unwrapped.whenFalse);
    if (whenTrue && whenFalse) {
      return [...whenTrue, ...whenFalse];
    }
  }
  return null;
}

function extractTranslatorCallNamespace(
  call: ts.CallExpression,
): string | undefined {
  let fnName: string | null = null;
  if (ts.isIdentifier(call.expression)) {
    fnName = call.expression.text;
  } else if (ts.isPropertyAccessExpression(call.expression)) {
    fnName = call.expression.name.text;
  }
  if (
    fnName !== "useTranslations" &&
    fnName !== "getTranslations" &&
    fnName !== "createTranslator"
  ) {
    return undefined;
  }
  if (call.arguments.length === 0) return "";
  const arg0 = unwrapExpression(call.arguments[0]!);
  const literalNs = extractStaticString(arg0);
  if (literalNs !== null) return literalNs;
  if (ts.isObjectLiteralExpression(arg0)) {
    const nsProp = arg0.properties.find(
      (prop): prop is ts.PropertyAssignment =>
        ts.isPropertyAssignment(prop) &&
        ((ts.isIdentifier(prop.name) && prop.name.text === "namespace") ||
          (ts.isStringLiteral(prop.name) && prop.name.text === "namespace")),
    );
    if (!nsProp) return "";
    return extractStaticString(nsProp.initializer) ?? undefined;
  }
  return undefined;
}

function extractTranslatorNamespaceFromInit(
  initExpr: ts.Expression,
): string | undefined {
  let expr = unwrapExpression(initExpr);
  if (ts.isAwaitExpression(expr)) {
    expr = unwrapExpression(expr.expression);
  }
  if (!ts.isCallExpression(expr)) return undefined;
  return extractTranslatorCallNamespace(expr);
}

function extractStaticObjectKeys(expr: ts.Expression): Set<string> | null {
  const unwrapped = unwrapExpression(expr);
  if (!ts.isObjectLiteralExpression(unwrapped)) return null;
  const keys = new Set<string>();
  for (const prop of unwrapped.properties) {
    if (ts.isSpreadAssignment(prop)) return null;
    if (ts.isShorthandPropertyAssignment(prop)) {
      keys.add(prop.name.text);
    } else if (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) {
      if (
        ts.isIdentifier(prop.name) ||
        ts.isStringLiteral(prop.name) ||
        ts.isNumericLiteral(prop.name)
      ) {
        keys.add(prop.name.text);
      } else {
        return null;
      }
    } else {
      return null;
    }
  }
  return keys;
}

function collectBindingIdentifiers(
  binding: ts.BindingName,
  out: Set<string>,
): void {
  if (ts.isIdentifier(binding)) {
    out.add(binding.text);
  } else {
    for (const element of binding.elements) {
      if (ts.isBindingElement(element)) {
        collectBindingIdentifiers(element.name, out);
      }
    }
  }
}

describe("Guard 5: code-to-catalog key existence, rich-tag & interpolation argument parity", () => {
  it("verifies every static namespace, catalog key, rich-text call, and inline interpolation object across src/", () => {
    const files = walkProductionTsFiles(SRC_ROOT);
    const unknownNamespaces: string[] = [];
    const missingKeys: string[] = [];
    const plainCallsToRichKeys: string[] = [];
    const interpolationMismatches: string[] = [];
    let verifiedCalls = 0;

    for (const absPath of files) {
      const sourceText = readFileSync(absPath, "utf8");
      if (
        !sourceText.includes("useTranslations") &&
        !sourceText.includes("getTranslations") &&
        !sourceText.includes("createTranslator")
      ) {
        continue;
      }

      const relPath = path.relative(REPO_ROOT, absPath).replaceAll("\\", "/");
      const sf = ts.createSourceFile(
        relPath,
        sourceText,
        ts.ScriptTarget.Latest,
        false,
        absPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const lineOf = (node: ts.Node): number =>
        sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

      const visit = (node: ts.Node, scope: Map<string, string>): void => {
        let currentScope = scope;
        if (
          ts.isSourceFile(node) ||
          ts.isBlock(node) ||
          ts.isFunctionLike(node) ||
          ts.isCaseClause(node) ||
          ts.isDefaultClause(node)
        ) {
          currentScope = new Map(scope);
          if (ts.isFunctionLike(node)) {
            const shadowed = new Set<string>();
            for (const param of node.parameters) {
              collectBindingIdentifiers(param.name, shadowed);
            }
            for (const name of shadowed) {
              currentScope.delete(name);
            }
          }
        }

        if (ts.isVariableDeclaration(node)) {
          if (ts.isIdentifier(node.name) && node.initializer) {
            const ns = extractTranslatorNamespaceFromInit(node.initializer);
            if (ns !== undefined) {
              currentScope.set(node.name.text, ns);
            } else {
              currentScope.delete(node.name.text);
            }
          } else {
            const shadowed = new Set<string>();
            collectBindingIdentifiers(node.name, shadowed);
            for (const name of shadowed) {
              currentScope.delete(name);
            }
          }
        }

        if (ts.isCallExpression(node)) {
          // Validate static namespace on every translator factory call directly.
          const factoryNs = extractTranslatorCallNamespace(node);
          if (
            factoryNs !== undefined &&
            factoryNs !== "" &&
            !EN_CATALOG.branches.has(factoryNs) &&
            !EN_CATALOG.flat.has(factoryNs)
          ) {
            unknownNamespaces.push(
              `${relPath}:${lineOf(node)} unknown namespace "${factoryNs}"`,
            );
          }

          let varName: string | null = null;
          let method: "plain" | "rich" | "markup" | "raw" | "has" = "plain";
          if (ts.isIdentifier(node.expression)) {
            varName = node.expression.text;
          } else if (
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression)
          ) {
            const prop = node.expression.name.text;
            if (
              prop === "rich" ||
              prop === "markup" ||
              prop === "raw" ||
              prop === "has"
            ) {
              varName = node.expression.expression.text;
              method = prop;
            }
          }

          if (
            varName !== null &&
            currentScope.has(varName) &&
            method !== "has" &&
            node.arguments.length >= 1
          ) {
            const ns = currentScope.get(varName)!;
            const staticKeys = extractStaticKeys(node.arguments[0]!);
            if (staticKeys) {
              verifiedCalls += 1;
              const fullKeys = staticKeys.map((k) => (ns ? `${ns}.${k}` : k));
              const resolvedLeaves: string[] = [];

              for (const fullKey of fullKeys) {
                const exists =
                  method === "raw"
                    ? EN_CATALOG.flat.has(fullKey) ||
                      EN_CATALOG.branches.has(fullKey)
                    : EN_CATALOG.flat.has(fullKey);
                if (!exists) {
                  missingKeys.push(
                    `${relPath}:${lineOf(node)} ${varName}${method === "plain" ? "" : `.${method}`}("${fullKey}")`,
                  );
                } else if (EN_CATALOG.flat.has(fullKey)) {
                  resolvedLeaves.push(fullKey);
                }
              }

              if (
                method !== "raw" &&
                resolvedLeaves.length === fullKeys.length
              ) {
                for (const leafKey of resolvedLeaves) {
                  const info = EN_INSPECTION.get(leafKey)!;
                  if (method === "plain" && info.tags.size > 0) {
                    plainCallsToRichKeys.push(
                      `${relPath}:${lineOf(node)} plain ${varName}("${leafKey}") requires .rich/.markup for tags [${[...info.tags].sort().join(", ")}]`,
                    );
                  }
                }

                const valuesArg = node.arguments[1];
                if (!valuesArg) {
                  for (const leafKey of resolvedLeaves) {
                    const info = EN_INSPECTION.get(leafKey)!;
                    const required =
                      method === "plain"
                        ? info.args
                        : new Set([...info.args, ...info.tags]);
                    if (required.size > 0) {
                      interpolationMismatches.push(
                        `${relPath}:${lineOf(node)} "${leafKey}" missing required args [${[...required].sort().join(", ")}]`,
                      );
                    }
                  }
                } else {
                  const passedKeys = extractStaticObjectKeys(valuesArg);
                  if (passedKeys) {
                    const unionExpected = new Set<string>();
                    for (const leafKey of resolvedLeaves) {
                      const info = EN_INSPECTION.get(leafKey)!;
                      const required =
                        method === "plain"
                          ? info.args
                          : new Set([...info.args, ...info.tags]);
                      for (const name of required) {
                        unionExpected.add(name);
                      }
                      const missing = [...required]
                        .filter((name) => !passedKeys.has(name))
                        .sort();
                      if (missing.length > 0) {
                        interpolationMismatches.push(
                          `${relPath}:${lineOf(node)} "${leafKey}" missing args [${missing.join(", ")}] (passed [${[...passedKeys].sort().join(", ")}])`,
                        );
                      }
                    }
                    const extra = [...passedKeys]
                      .filter((name) => !unionExpected.has(name))
                      .sort();
                    if (extra.length > 0) {
                      interpolationMismatches.push(
                        `${relPath}:${lineOf(node)} "${resolvedLeaves.join(" | ")}" unused args [${extra.join(", ")}] (expected [${[...unionExpected].sort().join(", ")}])`,
                      );
                    }
                  }
                }
              }
            }
          }
        }

        ts.forEachChild(node, (child) => visit(child, currentScope));
      };

      visit(sf, new Map());
    }

    expect(verifiedCalls).toBeGreaterThan(5000);
    expect(unknownNamespaces, "Unknown static translation namespaces").toEqual(
      [],
    );
    expect(missingKeys, "Missing catalog keys referenced from src/").toEqual(
      [],
    );
    expect(
      plainCallsToRichKeys,
      "Plain t() calls targeting rich-text tag messages",
    ).toEqual([]);
    expect(
      interpolationMismatches,
      "Missing or unused interpolation arguments in translator calls",
    ).toEqual([]);
  }, 15_000);
});
