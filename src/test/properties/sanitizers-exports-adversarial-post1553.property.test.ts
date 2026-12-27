import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { strToU8, zipSync } from "fflate";
import { z } from "zod";
import { ServerMarkdown, markdownUrlTransform } from "~/app/_components/server-markdown";
import { buildStarterAboutBlocks, getAboutContent } from "~/lib/about-content";
import { resolveBranding } from "~/lib/branding-config";
import {
  applyContactMethodPreset,
  contactMentionsPhoneMethod,
  contactPreferenceMissingPhone,
  detectContactMethodPreset,
  extractPhoneDigits,
  formatSignupReportContact,
} from "~/lib/contact-preference";
import {
  courseName,
  inheritedSubjectIds,
  isActiveCourseSubject,
  sortCourseChoices,
} from "~/lib/course-catalogue";
import {
  MAX_IMPORT_BYTES,
  courseImportInput,
  parseCourseImport,
} from "~/lib/course-import";
import { toCsv, type CsvCell } from "~/lib/csv";
import {
  emailLocaleFromHeaders,
  emailText,
  normalizeEmailLocale,
} from "~/lib/email-locale";
import { isValidEmailAddress } from "~/lib/email-validation";
import { eventTitle } from "~/lib/event-title";
import {
  distanceToRect,
  measurePillMetrics,
  overlapArea,
  segmentCrossesRect,
  wrapLabel,
} from "~/lib/help/annotation-geometry";
import { getDisplayCallouts } from "~/lib/help/screenshot-copy";
import type { HelpScreenshot } from "~/lib/help/screenshots";
import { validatePublishedCaptureRoute } from "~/lib/help/capture-route";
import { buildHelpSearchText } from "~/lib/help/search-text";
import type { HelpArticle } from "~/lib/help/types";
import {
  DEFAULT_NAME_FIELDS,
  NAME_ACCOUNT_TYPES,
  NAME_FIELD_KEYS,
  hasDisplayableName,
  missingPersonNames,
  nameAccountType,
  nameFieldPolicies,
  normalizeNewNames,
} from "~/lib/name-field-policy";
import {
  isNotificationRecordDestination,
  navigateNotificationFragment,
  schoolCalendarHashDate,
} from "~/lib/notification-navigation";
import {
  isSafeBlockHref,
  isSafeImageId,
  layoutSchema,
  resolveLocalized,
} from "~/lib/page-blocks";
import {
  fullPersonName,
  latinName,
  nameDraft,
  optionalPersonNameFields,
  personNameEdit,
  personNameSchema,
  unsplitLegacyName,
} from "~/lib/person-name";
import {
  applicablePolicySlugs,
  localizedSnapshot,
  policyActionTarget,
  policySnapshotDocuments,
} from "~/lib/policy-evidence";
import { getPrivacyPolicy } from "~/lib/privacy-policy";
import { shortSignupHref } from "~/lib/public-signup-links";
import {
  TRANSFER_MAX_BYTES,
  TRANSFER_MAX_ROWS,
  decodeRecordCell,
  parseRecordCsv,
  recordCsv,
  transferFilesSchema,
  type TransferFile,
} from "~/lib/record-transfer";
import {
  createRecordArchive,
  readRecordArchive,
} from "~/lib/record-transfer-archive";
import {
  requestBoardTarget,
  requestStaffDestination,
} from "~/lib/request-notification-destination";
import { returnDestination } from "~/lib/return-destination";
import {
  isRegularTutoringPaused,
  isRegularTutoringPausedAt,
  tutoringPauseSemanticRanges,
} from "~/lib/tutoring-policy";
import {
  tutorDirectoryAnchor,
  tutorDirectoryHref,
  tutorIdFromDirectoryHash,
} from "~/lib/tutor-directory-link";
import {
  USERNAME_MAX_LENGTH,
  accountUsernameSchema,
  defaultUsername,
  usernameCandidates,
  usernameSlug,
} from "~/lib/username";
import {
  emailPreferenceLabel,
  escapeHtml,
  formatEmailSentLine,
  requiredCategoryFooter,
} from "~/server/email/copy-primitives";
import { renderEmail, type EmailBlock } from "~/server/email/template";
import { emailOrigin, emailUrl, notificationDestination } from "~/server/email/urls";
import { FONT_NAME, HAS_CJK, fontFor, type FontWeight } from "~/server/help/pdf-primitives";
import { publicQrOrigin } from "~/server/public-qr/origin";
import { publicQrUrlLines } from "~/server/public-qr/url-lines";
import {
  PROP_RUNS,
  boundedDateArb,
  ianaTimeZoneArb,
  isoDateKeyArb,
  permuteWithKeys,
  prototypeKeyArb,
  safeIdArb,
} from "./helpers";

/**
 * Post-#1553 Adversarial Property-Based Suite:
 * Export / CSV / ZIP / HTML / Email / PDF / Markdown / URL / Identity Sanitizers
 * & Formula-Injection Defenses.
 *
 * Pure zero-DB suite (unit-node): exercises Unicode edge cases, OWASP CSV formula
 * obfuscation, Zip Slip / spoofed-header archives, opaque-origin & percent-encoded
 * redirect/role-gate bypasses, XSS/Markdown/URL sanitization, PDF font selection,
 * surrogate-safe QR wrapping, and bounded linear-time regex performance.
 */

// ---------------------------------------------------------------------------
// Shared Adversarial Unicode & Injection Arbitraries
// ---------------------------------------------------------------------------

const BIDI_CONTROLS = [
  "\u200e",
  "\u200f",
  "\u061c",
  "\u202a",
  "\u202b",
  "\u202c",
  "\u202d",
  "\u202e",
  "\u2066",
  "\u2067",
  "\u2068",
  "\u2069",
] as const;

const ZERO_WIDTH_AND_FORMAT = [
  "\u200b",
  "\u200c",
  "\u200d",
  "\ufeff",
  "\u00ad",
  "\u2060",
] as const;

const COMBINING_MARKS = [
  "\u0300",
  "\u0301",
  "\u0308",
  "\u0336",
  "\u034f",
  "\u036f",
] as const;

const LINE_SEPARATORS = ["\u0085", "\u2028", "\u2029"] as const;

const C0_AND_C1_CONTROLS = [
  "\u0000",
  "\u0001",
  "\u0007",
  "\u0008",
  "\u0009",
  "\u000a",
  "\u000b",
  "\u000c",
  "\u000d",
  "\u001b",
  "\u001f",
  "\u007f",
  "\u0080",
  "\u0085",
  "\u009f",
] as const;

const CJK_SAMPLES = [
  "中",
  "國",
  "輔導",
  "伙伴",
  "⼀", // Kangxi radical One (U+2F00)
  "⼁", // Kangxi radical Line (U+2F01)
  "𠮷", // CJK Extension B (U+20BB7)
  "𠀀", // CJK Extension B (U+20000)
  "𪚥", // CJK Extension B (U+2A6A5)
] as const;

const EMOJI_SAMPLES = ["🎓", "🚀", "👩‍💻", "👨‍👩‍👧‍👦", "🇺🇸"] as const;

const FORMULA_LEADERS = ["=", "+", "-", "@", "＝", "＋", "－", "＠"] as const;

const adversarialAtomArb: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom(
    "a",
    "Z",
    "0",
    " ",
    ",",
    '"',
    "'",
    "\\",
    "<",
    ">",
    "&",
    "/",
    "?",
    "#",
    "%",
    "İ",
    "ß",
    "ﬁ",
    "é",
    "а", // Cyrillic small a (homoglyph)
    "ο", // Greek small omicron (homoglyph)
  ),
  fc.constantFrom(...BIDI_CONTROLS),
  fc.constantFrom(...ZERO_WIDTH_AND_FORMAT),
  fc.constantFrom(...COMBINING_MARKS),
  fc.constantFrom(...LINE_SEPARATORS),
  fc.constantFrom(...C0_AND_C1_CONTROLS),
  fc.constantFrom(...CJK_SAMPLES),
  fc.constantFrom(...EMOJI_SAMPLES),
  fc.constantFrom(...FORMULA_LEADERS),
);

/** Well-formed UTF-16 string composed of adversarial Unicode, CJK, bidi, Zalgo, controls & punctuation. */
const adversarialUnicodeArb = (minAtoms = 0, maxAtoms = 16): fc.Arbitrary<string> =>
  fc
    .array(adversarialAtomArb, { minLength: minAtoms, maxLength: maxAtoms })
    .map((parts) => parts.join(""));

const invisibleFormulaPrefixArb: fc.Arbitrary<string> = fc
  .array(
    fc.oneof(
      fc.constantFrom(" ", "\t", "\r", "\n", "\u00a0"),
      fc.constantFrom(...ZERO_WIDTH_AND_FORMAT),
      fc.constantFrom(...BIDI_CONTROLS),
      fc.constantFrom(...LINE_SEPARATORS),
    ),
    { minLength: 1, maxLength: 5 },
  )
  .map((parts) => parts.join(""));

const obfuscatedDangerousSchemeArb: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom(
    "javascript:alert(1)",
    "jAvAsCrIpT:alert(1)",
    "JAVASCRIPT:void(0)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "java\rscript:alert(1)",
    "\u0001javascript:alert(1)",
    "\u0000javascript:alert(1)",
    "\u0085javascript:alert(1)",
    " javascript:alert(1)",
    "vbscript:msgbox(1)",
    "VbScRiPt:msgbox(1)",
    "data:text/html,<script>alert(1)</script>",
    "DaTa:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
    "file:///etc/passwd",
    "blob:https://evil.example/uuid",
    "irc://irc.evil.example/chan",
    "xmpp:attacker@evil.example",
  ),
  fc
    .tuple(
      fc.constantFrom("//", "/\\", "\\/", "\\\\", "///", "/a/..//", "/a/%2e%2e//"),
      safeIdArb(2, 12),
    )
    .map(([prefix, host]) => `${prefix}${host}.evil.example/path`),
);

const credentialHttpUrlArb: fc.Arbitrary<string> = fc
  .tuple(
    fc.constantFrom("http", "https"),
    safeIdArb(1, 8),
    safeIdArb(1, 8),
    safeIdArb(2, 10),
    fc.constantFrom("both", "userOnly", "passOnly"),
  )
  .map(([proto, user, pass, host, mode]) => {
    const creds =
      mode === "both" ? `${user}:${pass}` : mode === "userOnly" ? user : `:${pass}`;
    return `${proto}://${creds}@${host}.example.org/p`;
  });

const alphaStringArb = (minLength: number, maxLength: number) =>
  fc.string({
    unit: fc.constantFrom(
      ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""),
    ),
    minLength,
    maxLength,
  });

function isWellFormedUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function parseStrictRfc4180(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && csv[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i += 1;
    } else {
      cell += ch;
    }
  }
  expect(inQuotes).toBe(false);
  row.push(cell);
  rows.push(row);
  return rows;
}

function extractHtmlTags(html: string) {
  const tags: {
    tagName: string;
    attrNames: string[];
    attrs: Map<string, string>;
  }[] = [];
  const tagRe =
    /<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^>"']*(?:"[^"]*"|'[^']*'))*[^>]*)>/g;
  for (const match of html.matchAll(tagRe)) {
    const tagName = match[1]!.toLowerCase();
    const rawAttrs = match[2] ?? "";
    const attrNames: string[] = [];
    const attrs = new Map<string, string>();
    const attrRe =
      /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    for (const am of rawAttrs.matchAll(attrRe)) {
      const name = am[1]!.toLowerCase();
      attrNames.push(name);
      attrs.set(name, am[2] ?? am[3] ?? am[4] ?? "");
    }
    tags.push({ tagName, attrNames, attrs });
  }
  return tags;
}

function assertSafeRenderedHtml(html: string) {
  const tags = extractHtmlTags(html);
  for (const { tagName, attrNames, attrs } of tags) {
    expect(["script", "iframe", "svg", "object", "embed"]).not.toContain(
      tagName,
    );
    for (const attr of attrNames) {
      expect(attr.startsWith("on")).toBe(false);
    }
    const href = attrs.get("href");
    if (href !== undefined) {
      expect(href).not.toMatch(/^(?:javascript|vbscript|data):/i);
      expect(href.startsWith("//")).toBe(false);
    }
    const src = attrs.get("src");
    if (src !== undefined) {
      expect(src).not.toMatch(/^(?:javascript|vbscript|data):/i);
      expect(src.startsWith("//")).toBe(false);
    }
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ===========================================================================
// Cluster 1: Adversarial CSV Formula-Injection & Record Transfer Round-Trip
// ===========================================================================
describe("Cluster 1: Adversarial CSV formula-injection defenses & lossless record transfer", () => {
  it("neutralizes formula triggers hidden behind zero-width, bidi, line-separator, and C0/C1 control prefixes", () => {
    const obfuscatedFormulaArb = fc.oneof(
      fc
        .tuple(
          invisibleFormulaPrefixArb,
          fc.constantFrom(...FORMULA_LEADERS),
          adversarialUnicodeArb(0, 10),
        )
        .map(([prefix, leader, tail]) => `${prefix}${leader}${tail}`),
      fc
        .tuple(
          fc.array(fc.constantFrom(...ZERO_WIDTH_AND_FORMAT, ...BIDI_CONTROLS), {
            minLength: 0,
            maxLength: 3,
          }),
          fc.constantFrom(...C0_AND_C1_CONTROLS),
          adversarialUnicodeArb(0, 10),
        )
        .map(([fmt, ctrl, tail]) => `${fmt.join("")}${ctrl}${tail}`),
    );

    fc.assert(
      fc.property(obfuscatedFormulaArb, (cell) => {
        const csv = toCsv([[cell]]);
        // Every neutralized formula/control cell MUST be RFC-4180 quoted and apostrophe-prefixed.
        expect(csv.startsWith('"') && csv.endsWith('"')).toBe(true);
        const parsed = parseStrictRfc4180(csv);
        expect(parsed).toEqual([[`'${cell}`]]);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("preserves RFC-4180 cell boundaries across embedded newlines followed by formula leaders, quotes, commas, and benign Unicode", () => {
    const embeddedNewlineFormulaArb = fc
      .tuple(
        fc.constantFrom("note", "中文", "🎓", 'a"b,c'),
        fc.constantFrom("\n", "\r\n", "\r"),
        fc.constantFrom(...FORMULA_LEADERS),
        safeIdArb(1, 10),
      )
      .map(([head, nl, leader, tail]) => `${head}${nl}${leader}${tail}`);

    const cellArb: fc.Arbitrary<CsvCell> = fc.oneof(
      embeddedNewlineFormulaArb,
      fc.constantFrom(...CJK_SAMPLES, ...EMOJI_SAMPLES),
      fc.integer({ min: -100_000, max: 100_000 }),
      fc.constant(null),
    );

    fc.assert(
      fc.property(
        fc.array(
          fc.array(cellArb, { minLength: 1, maxLength: 5 }),
          { minLength: 1, maxLength: 6 },
        ),
        (rows) => {
          const width = rows[0]!.length;
          const rect = rows.map((row) =>
            Array.from({ length: width }, (_, idx) => row[idx] ?? null),
          );
          const csv = toCsv(rect);
          const parsed = parseStrictRfc4180(csv);
          expect(parsed).toHaveLength(rect.length);
          for (let r = 0; r < rect.length; r++) {
            expect(parsed[r]).toHaveLength(width);
            for (let c = 0; c < width; c++) {
              const raw = rect[r]![c];
              if (raw === null) expect(parsed[r]![c]).toBe("");
              else if (typeof raw === "number")
                expect(parsed[r]![c]).toBe(String(raw));
              else expect(parsed[r]![c]).toBe(raw);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("round-trips 1-column AND multi-column recordCsv losslessly including trailing empty strings, obfuscated formulas, and prototype keys", () => {
    const cellArb = fc.oneof(
      fc.constant(null),
      fc.constant(""),
      fc.constantFrom(
        "\\N",
        "\\\\N",
        "'",
        "''",
        "\\",
        "\\'",
        "'\\",
        "\u200b=CMD|' /C calc'!A0",
        "\u202e+1+1",
        "\u0085=1+1",
        "\ufeff=SUM(A1)",
        "\u00ad-2+3",
        "a\r\n=1+1",
      ),
      adversarialUnicodeArb(0, 12),
    );

    const tableArb = fc
      .uniqueArray(
        fc.oneof(alphaStringArb(2, 10), prototypeKeyArb),
        { minLength: 1, maxLength: 4 },
      )
      .chain((columns) =>
        fc.tuple(
          fc.constant(columns),
          fc.array(
            fc.array(cellArb, {
              minLength: columns.length,
              maxLength: columns.length,
            }),
            { minLength: 1, maxLength: 8 },
          ),
        ),
      );

    fc.assert(
      fc.property(tableArb, ([columns, valueRows]) => {
        const objects = valueRows.map((values) => {
          const record: Record<string, unknown> = {};
          columns.forEach((col, idx) => {
            Object.defineProperty(record, col, {
              value: values[idx],
              enumerable: true,
              configurable: true,
              writable: true,
            });
          });
          return record;
        });
        const encoded = recordCsv(columns, objects);
        expect(encoded.startsWith("\uFEFF")).toBe(true);

        const parsed = parseRecordCsv(encoded);
        const parsedWithTrailingCrlf = parseRecordCsv(`${encoded}\r\n`);
        expect(parsedWithTrailingCrlf).toEqual(parsed);

        const [header, ...dataRows] = parsed;
        expect(header).toEqual(columns);
        expect(dataRows).toHaveLength(valueRows.length);
        for (let r = 0; r < valueRows.length; r++) {
          const decoded = dataRows[r]!.map((cell) => decodeRecordCell(cell));
          expect(decoded).toEqual(valueRows[r]);
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Missing prototype-named column on a plain object must serialize as null (\N), never Object.prototype[key].
    fc.assert(
      fc.property(prototypeKeyArb, (protoCol) => {
        const csv = recordCsv([protoCol], [{}]);
        const [, row] = parseRecordCsv(csv);
        expect(decodeRecordCell(row![0]!)).toBeNull();
      }),
      { numRuns: 10 },
    );
  });

  it("enforces TRANSFER_MAX_ROWS bound and rejects empty/malformed CSV inputs", () => {
    expect(() => parseRecordCsv("")).toThrow(/empty/i);
    expect(() => parseRecordCsv("\uFEFF")).toThrow(/empty/i);

    const exactLimitCsv = `id\r\n${Array.from({ length: TRANSFER_MAX_ROWS }, (_, i) => `r${i}`).join("\r\n")}`;
    expect(parseRecordCsv(exactLimitCsv)).toHaveLength(TRANSFER_MAX_ROWS + 1);

    const overLimitCsv = `${exactLimitCsv}\r\noverflow`;
    expect(() => parseRecordCsv(overLimitCsv)).toThrow(/5,000/);
  });
});

// ===========================================================================
// Cluster 2: ZIP Archive Hardening, Zip Slip & Prototype Safety
// ===========================================================================
describe("Cluster 2: ZIP archive Zip Slip, spoofed-header & prototype-pollution defenses", () => {
  it("rejects Zip Slip, absolute paths, NUL bytes, Windows reserved names with extensions, and local/central header mismatches", () => {
    const badZipNameArb = fc.oneof(
      safeIdArb(1, 8).map((s) => `../${s}.csv`),
      safeIdArb(1, 8).map((s) => `..\\${s}.csv`),
      safeIdArb(1, 8).map((s) => `/${s}.csv`),
      safeIdArb(1, 8).map((s) => `C:\\${s}.csv`),
      safeIdArb(1, 8).map((s) => `a/b/${s}.csv`),
      safeIdArb(1, 8).map((s) => `${s}\u0000.csv`),
      fc.constantFrom(
        ".hidden.csv",
        "CON.txt",
        "NUL.csv.exe",
        "PRN",
        "AUX.CSV",
        "中文.csv",
        "Tutor\u202e.csv",
        "Tutor .csv",
      ),
    );

    fc.assert(
      fc.property(badZipNameArb, adversarialUnicodeArb(0, 12), (name, body) => {
        const bytes = zipSync({ [name]: strToU8(body) }, { level: 0 });
        expect(() => readRecordArchive(bytes)).toThrow(
          "ZIP contains an unsupported or duplicate filename.",
        );
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // Local header filename spoofed to differ from Central Directory filename must fail closed.
    const good = zipSync({ "Alpha.csv": strToU8("id\r\n1") }, { level: 0 });
    const spoofed = new Uint8Array(good);
    // Local file header filename starts at byte 30 ("Alpha.csv"). Overwrite only the local header to "Betaa.csv".
    const localReplacement = strToU8("Betaa.csv");
    spoofed.set(localReplacement, 30);
    expect(() => readRecordArchive(spoofed)).toThrow(
      "ZIP contains an unsupported or duplicate filename.",
    );

    // Oversized archive bytes fail before unzipping.
    const fakeOversized = new Uint8Array(TRANSFER_MAX_BYTES + 1);
    expect(() => readRecordArchive(fakeOversized)).toThrow(/5 MiB/);
  });

  it("round-trips adversarial Unicode and 0-byte CSV files losslessly and resists __proto__ filenames in createRecordArchive", () => {
    const filesArb = fc
      .uniqueArray(alphaStringArb(1, 10), { minLength: 1, maxLength: 4 })
      .chain((names) =>
        fc.tuple(
          ...names.map((base) =>
            fc
              .oneof(fc.constant(""), adversarialUnicodeArb(1, 14))
              .map((text): TransferFile => ({ name: `${base}.csv`, text })),
          ),
        ),
      );

    fc.assert(
      fc.property(filesArb, (files) => {
        const archive = createRecordArchive(files);
        const extracted = readRecordArchive(archive);
        const sortByName = (list: readonly TransferFile[]) =>
          [...list].sort((a, b) => a.name.localeCompare(b.name));
        expect(sortByName(extracted)).toEqual(sortByName(files));
      }),
      { numRuns: PROP_RUNS.heavy },
    );

    // Prototype keys, traversal paths, and duplicate filenames are rejected at archive creation time too.
    for (const badFiles of [
      [{ name: "__proto__", text: "ignored" }],
      [{ name: "../Tutor.csv", text: "id\r\n1" }],
      [
        { name: "Tutor.csv", text: "id\r\n1" },
        { name: "Tutor.csv", text: "id\r\n2" },
      ],
    ]) {
      expect(() => createRecordArchive(badFiles)).toThrow(
        "ZIP contains an unsupported or duplicate filename.",
      );
    }

    // End-to-end recordCsv -> createRecordArchive -> readRecordArchive -> parseRecordCsv -> decodeRecordCell
    // verifies UTF-8 BOM preservation inside ZIPs AND single-column trailing empty rows together.
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.constant(null),
            fc.constant(""),
            fc.constant("\uFEFF=1+1"),
            fc.constant("\u200b+CMD"),
            adversarialUnicodeArb(0, 10),
          ),
          { minLength: 1, maxLength: 6 },
        ),
        (values) => {
          const csvText = recordCsv(
            ["value"],
            values.map((value) => ({ value })),
          );
          const zipBytes = createRecordArchive([{ name: "Record.csv", text: csvText }]);
          const [extracted] = readRecordArchive(zipBytes);
          expect(extracted?.text).toBe(csvText);
          const [, ...rows] = parseRecordCsv(extracted!.text);
          expect(rows.map((r) => decodeRecordCell(r[0]!))).toEqual(values);
        },
      ),
      { numRuns: PROP_RUNS.heavy },
    );

    // transferFilesSchema rejects oversized multi-byte UTF-8 payloads even when JS string length < 5 MiB.
    expect(
      transferFilesSchema.safeParse([
        { name: "Tutor.csv", text: "𠮷".repeat(Math.ceil(TRANSFER_MAX_BYTES / 4) + 1) },
      ]).success,
    ).toBe(false);
  });
});

// ===========================================================================
// Cluster 3: Open-Redirect, Opaque-Origin, SSRF & Destination Navigation
// ===========================================================================
describe("Cluster 3: Open-redirect, opaque-origin, SSRF & destination navigation guards", () => {
  it("returnDestination always returns a safe single-slash local path, rejects opaque origins & C1 controls, and is idempotent", () => {
    const originArb = fc.oneof(
      fc.constant(undefined),
      fc.constant("https://school.example"),
      fc.constant("http://localhost:3000"),
      // Opaque & non-HTTP(S) origins whose URL.origin === "null"
      fc.constantFrom(
        "file:///tmp",
        "about:blank",
        "data:text/html,hi",
        "javascript:void(0)",
        "mailto:user@school.example",
        "not-a-url",
      ),
    );
    const inputArb = fc.oneof(
      obfuscatedDangerousSchemeArb,
      credentialHttpUrlArb,
      adversarialUnicodeArb(0, 16),
      fc.constantFrom(
        "mailto:https://evil.example/phish",
        "javascript:alert(1)",
        "/messages\u0085",
        "/messages/%c2%85",
        "/messages\u009f",
        "/%61pi/auth/signout",
        "/%41PI/trpc",
        "/LOGIN/x",
        "/%73ignin?next=/admin",
        "/%73ignout",
        "/a/..//evil.example",
        "/a/%2e%2e//evil.example",
        "https://school.example/messages?tab=all#top",
        "https://school.example/api/secret",
        "https://school.example.evil.com/messages",
        "/messages?q=1#s",
      ),
      fc.constant(null as unknown as string),
      fc.constant(123 as unknown as string),
    );

    fc.assert(
      fc.property(inputArb, originArb, (raw, origin) => {
        const out = returnDestination(raw, origin);
        expect(out.startsWith("/")).toBe(true);
        expect(out.startsWith("//")).toBe(false);
        expect(out).not.toMatch(/[\\\s\u0000-\u001f\u007f-\u009f]/);
        const parsed = new URL(out, "https://internal.invalid");
        expect(parsed.origin).toBe("https://internal.invalid");
        const decodedPath = decodeURIComponent(parsed.pathname);
        expect(decodedPath.startsWith("/")).toBe(true);
        expect(decodedPath.startsWith("//")).toBe(false);
        expect(decodedPath).not.toMatch(/^\/(?:api|login|signin|signout)(?:\/|$)/i);
        // Strictly idempotent
        expect(returnDestination(out)).toBe(out);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Explicit regression: opaque origins must fail closed to "/".
    for (const opaque of ["file:///tmp", "about:blank", "data:text/html,x", "javascript:void(0)"]) {
      expect(returnDestination("mailto:https://evil.example/phish", opaque)).toBe("/");
      expect(returnDestination("javascript:alert(1)", opaque)).toBe("/");
      expect(returnDestination("/messages", opaque)).toBe("/");
    }
  });

  it("notificationDestination blocks percent-encoded and mixed-case /admin paths for non-staff roles", () => {
    const adminBypassPathArb = fc.oneof(
      fc.constantFrom(
        "/admin",
        "/admin/users",
        "/ADMIN/approvals",
        "/Admin/requests?x=1",
        "/%61dmin/users",
        "/%41dmin/approvals",
        "/a%64min/requests",
        "/%61%64%6d%69%6e/pairings#p1",
      ),
      safeIdArb(1, 8).map((id) => `/%61dmin/requests#request-signup-${id}`),
    );
    const nonStaffRoleArb = fc.constantFrom("STUDENT", "TUTOR", "CREW", "VIEWER", "", "__proto__");
    const staffRoleArb = fc.constantFrom("HEAD", "ADMIN", "COORDINATOR");

    fc.assert(
      fc.property(adminBypassPathArb, nonStaffRoleArb, (dest, role) => {
        expect(notificationDestination("info", "program_update", dest, role)).toBe("/");
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(adminBypassPathArb, staffRoleArb, (dest, role) => {
        const out = notificationDestination("info", "program_update", dest, role);
        expect(out).toBe(returnDestination(dest));
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // Always respects messages & security-event pinning regardless of destination.
    fc.assert(
      fc.property(adversarialUnicodeArb(0, 12), nonStaffRoleArb, (dest, role) => {
        expect(notificationDestination("messages", "program_update", dest, role)).toBe("/messages");
        expect(notificationDestination("security", "security_changed", dest, role)).toBe("/my-account");
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("emailOrigin & publicQrOrigin enforce production origin guards (loopback, IPv4-mapped IPv6 for QR, credentials, paths, and non-HTTPS)", () => {
    const badEmailOriginArb = fc.oneof(
      fc.constantFrom(
        "",
        "http://school.example",
        "https://localhost",
        "https://127.0.0.1",
        "https://127.42.99.1:8443",
        "https://[::1]",
        "https://[0:0:0:0:0:0:0:1]",
        "https://0.0.0.0",
        "https://school.example/subpath",
        "https://school.example?a=1",
        "https://school.example#hash",
        "ftp://school.example",
        "javascript:alert(1)",
      ),
      credentialHttpUrlArb,
    );

    const badQrOnlyOriginArb = fc.constantFrom(
      "https://sub.localhost",
      "https://localhost.",
      "https://[::]",
      "https://[::ffff:127.0.0.1]",
      "https://[::ffff:127.255.255.254]",
      "https://[::ffff:0.0.0.0]",
    );

    fc.assert(
      fc.property(badEmailOriginArb, (authUrl) => {
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("AUTH_URL", authUrl);
        expect(() => emailOrigin()).toThrow();
        expect(() => publicQrOrigin()).toThrow();
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(badQrOnlyOriginArb, (authUrl) => {
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("AUTH_URL", authUrl);
        expect(() => publicQrOrigin()).toThrow();
      }),
      { numRuns: 12 },
    );

    fc.assert(
      fc.property(safeIdArb(2, 12), fc.integer({ min: 1, max: 65535 }), (sub, port) => {
        vi.stubEnv("NODE_ENV", "production");
        const cleanSub = sub.toLowerCase().replace(/[^a-z0-9]/g, "a");
        const origin = `https://${cleanSub}.school.example:${port}`;
        vi.stubEnv("AUTH_URL", `${origin}///`);
        const expected = new URL(origin).origin;
        expect(emailOrigin()).toBe(expected);
        expect(publicQrOrigin()).toBe(expected);
        const signedInUrl = new URL(emailUrl("/messages?a=1#h"));
        expect(signedInUrl.origin).toBe(expected);
        expect(signedInUrl.pathname).toBe("/signin");
        expect(returnDestination(signedInUrl.searchParams.get("callbackUrl"))).toBe("/messages?a=1#h");
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("shortSignupHref, tutorDirectoryLink, requestNotificationDestination, notificationNavigation & validatePublishedCaptureRoute uphold safety invariants", () => {
    // shortSignupHref: idempotent, prototype-safe, never turns external/protocol-relative into local.
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(
            "/register-account",
            "/signup",
            "/tutee-signup",
            "/signup/account",
            "/tutee-signup/account",
            "/tutor-signup",
            "/viewer-signup",
            "/crew-signup",
          ),
          obfuscatedDangerousSchemeArb,
          prototypeKeyArb,
          adversarialUnicodeArb(0, 12),
        ),
        fc.constantFrom("", "?ref=1", "#top", "?a=1&b=2#end"),
        (base, suffix) => {
          const href = `${base}${suffix}`;
          const shortened = shortSignupHref(href);
          expect(shortSignupHref(shortened)).toBe(shortened);
          if (!href.startsWith("/") || href.startsWith("//")) {
            expect(shortened).toBe(href);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // tutorDirectoryAnchor / tutorIdFromDirectoryHash round-trips arbitrary well-formed Unicode IDs <= 200 chars.
    fc.assert(
      fc.property(
        adversarialUnicodeArb(1, 20).filter((s) => s.length >= 1 && s.length <= 200),
        (id) => {
          const anchor = tutorDirectoryAnchor(id);
          expect(tutorDirectoryHref(id)).toBe(`/admin/users#${anchor}`);
          expect(tutorIdFromDirectoryHash(`#${anchor}`)).toBe(id);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
    expect(tutorIdFromDirectoryHash(`#tutor-${"a".repeat(201)}`)).toBeNull();
    expect(tutorIdFromDirectoryHash("#tutor-%E0%A4%A")).toBeNull();

    // requestStaffDestination / requestBoardTarget / isNotificationRecordDestination alignment.
    fc.assert(
      fc.property(
        fc.constantFrom("application" as const, "survey" as const, "signup" as const),
        safeIdArb(1, 128),
        (kind, id) => {
          const href = requestStaffDestination({ kind, id });
          expect(isNotificationRecordDestination(href)).toBe(true);
          const hash = href.slice(href.indexOf("#"));
          if (kind === "application") {
            expect(requestBoardTarget(hash)).toBeNull();
          } else {
            expect(requestBoardTarget(hash)).toEqual({ kind, id });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // schoolCalendarHashDate accepts valid ISO dates and rejects invalid/obfuscated dates.
    fc.assert(
      fc.property(isoDateKeyArb, (date) => {
        expect(schoolCalendarHashDate(`#school-calendar/${date}`)).toBe(date);
        expect(isNotificationRecordDestination(`/dashboard#school-calendar/${date}`)).toBe(true);
      }),
      { numRuns: PROP_RUNS.fast },
    );
    fc.assert(
      fc.property(obfuscatedDangerousSchemeArb, (bad) => {
        expect(isNotificationRecordDestination(bad)).toBe(false);
        expect(schoolCalendarHashDate(bad)).toBeNull();
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // navigateNotificationFragment fails closed without throwing on malformed hrefs.
    const fakeWindow = {
      location: { href: "https://school.example/admin/requests", origin: "https://school.example", pathname: "/admin/requests", search: "", hash: "" },
    };
    vi.stubGlobal("window", fakeWindow);
    const preventDefault = vi.fn();
    expect(() => navigateNotificationFragment("http://[::1", { preventDefault })).not.toThrow();
    expect(preventDefault).not.toHaveBeenCalled();

    // validatePublishedCaptureRoute never echoes submitted capability secrets in thrown errors.
    fc.assert(
      fc.property(
        safeIdArb(10, 20),
        fc.constantFrom(
          "/reset-password/",
          "/register/",
          "/history/claim/",
          "/unsubscribe/",
          "/reports/service-hours/",
          "/api/",
          "//evil.example/",
          "/my-account?token=",
        ),
        (secret, prefix) => {
          const candidate = `${prefix}${secret}`;
          let caught: unknown;
          try {
            validatePublishedCaptureRoute(candidate);
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(Error);
          expect((caught as Error).message).not.toContain(secret);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ===========================================================================
// Cluster 4: HTML / Email / Markdown / CMS Block XSS & Injection Defenses
// ===========================================================================
describe("Cluster 4: HTML / Email / Markdown / CMS Block XSS & URL sanitization", () => {
  it("renderEmail rejects credentials, malformed URLs, schemeless http:, whitespace, and C0/C1 controls uniformly across action, unsubscribe, and icon URLs", () => {
    const badUrlArb = fc.oneof(
      obfuscatedDangerousSchemeArb,
      credentialHttpUrlArb,
      fc.constantFrom(
        "https://",
        "http://",
        "https://[::1",
        "http:evil.example",
        "https:evil.example",
        " https://school.example/ok",
        "https://school.example/ok ",
        "https://school.example/a\r\nb",
        "https://school.example/a\tb",
        "https://school.example/a\u0000b",
        "https://school.example/a\u0085b",
        "https://school.example/a\u007fb",
      ),
    );

    fc.assert(
      fc.property(badUrlArb, (badUrl) => {
        expect(() =>
          renderEmail({
            brand: "SHBS",
            subject: "Notice",
            text: "Body",
            presentation: { action: { label: "Go", url: badUrl } },
          }),
        ).toThrow("Email actions require an HTTP(S) URL.");

        expect(() =>
          renderEmail({
            brand: "SHBS",
            subject: "Notice",
            text: "Body",
            presentation: { unsubscribeUrl: badUrl },
          }),
        ).toThrow(
          "Email unsubscribe links require an absolute HTTP(S) URL without credentials.",
        );

        expect(() =>
          renderEmail({
            brand: "SHBS",
            subject: "Notice",
            text: "Body",
            iconUrl: badUrl,
          }),
        ).toThrow(
          "Email icons require an absolute HTTP(S) URL without credentials.",
        );
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("escapeHtml and renderEmail neutralize XSS payloads across all fields and structured EmailBlocks", () => {
    const xssPayloadArb = fc
      .tuple(
        adversarialUnicodeArb(0, 8),
        fc.constantFrom(
          '<script>alert(1)</script>',
          '"><img src=x onerror=alert(1)>',
          "' onmouseover='alert(1)",
          "<svg/onload=alert(1)>",
          "<iframe srcdoc='<script>1</script>'>",
        ),
        adversarialUnicodeArb(0, 6),
      )
      .map(([a, xss, b]) => `${a}${xss}${b}`);

    fc.assert(
      fc.property(
        xssPayloadArb,
        xssPayloadArb,
        xssPayloadArb,
        xssPayloadArb,
        fc.constantFrom("en" as const, "zh" as const),
        (brand, subject, line, meta, locale) => {
          // escapeHtml leaves zero unescaped HTML meta-characters.
          const escaped = escapeHtml(line);
          expect(escaped).not.toMatch(/[<>"']/);
          expect(escaped.replace(/&(amp|lt|gt|quot|#39);/g, "")).not.toContain("&");

          const blocks: EmailBlock[] = [
            { type: "paragraph", text: line, tone: "default" },
            { type: "callout", tone: "notice", title: subject, lines: [line, meta] },
            {
              type: "schedule",
              heading: brand,
              rows: [{ time: "15:30", stateCue: line, title: subject, meta }],
              footnote: line,
            },
          ];

          const html = renderEmail({
            brand,
            subject,
            text: line,
            presentation: {
              locale,
              preview: line,
              eyebrow: brand,
              code: line,
              blocks,
              action: { label: line, url: "https://school.example/go?a=1&b=2" },
              unsubscribeUrl: "https://school.example/unsub?t=1",
              unsubscribeLabel: meta,
            },
            iconUrl: "https://school.example/icon.png",
          });

          assertSafeRenderedHtml(html);
          expect(html).toContain(`<title>${escapeHtml(subject)}</title>`);
          expect(requiredCategoryFooter(locale).length).toBeGreaterThan(0);
          expect(emailPreferenceLabel(locale, true).length).toBeGreaterThan(0);
          expect(emailPreferenceLabel(locale, false).length).toBeGreaterThan(0);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // formatEmailSentLine formats cleanly across all supported IANA time zones and locales
    fc.assert(
      fc.property(
        boundedDateArb,
        ianaTimeZoneArb,
        fc.constantFrom("en" as const, "zh" as const),
        (date, tz, locale) => {
          const line = formatEmailSentLine(date, tz, locale);
          expect(line).toContain(tz);
          expect(line.startsWith(locale === "zh" ? "发送时间：" : "Sent: ")).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("isSafeBlockHref blocks obfuscated schemes, backslashes, dot-segment //, schemeless http:, credentials, and C0/C1 controls", () => {
    const unsafeHrefArb = fc.oneof(
      obfuscatedDangerousSchemeArb,
      credentialHttpUrlArb,
      fc.constantFrom(
        "",
        "   ",
        "http:evil.example",
        "https:evil.example",
        "/foo\\bar",
        "/a/..//evil.example",
        "/a/%2e%2e//evil.example",
        "/ok\u0085",
        "/ok\u009f",
        `/${"a".repeat(2000)}`,
      ),
    );

    fc.assert(
      fc.property(unsafeHrefArb, (href) => {
        expect(isSafeBlockHref(href)).toBe(false);
        const parsed = layoutSchema.safeParse([
          {
            id: "b1",
            type: "BUTTONS",
            buttons: [{ label: { en: "Click" }, href, style: "primary" }],
          },
        ]);
        if (href !== "") expect(parsed.success).toBe(false);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        safeIdArb(2, 10),
        safeIdArb(1, 10),
        (host, seg) => {
          // Ensure a valid DNS label (avoid random invalid Punycode like `xn--_` under Node ICU UTS #46).
          const dnsHost = `h${host.toLowerCase().replace(/[^a-z0-9]/g, "a")}`;
          expect(isSafeBlockHref(`/${seg}`)).toBe(true);
          expect(isSafeBlockHref(`https://${dnsHost}.example.org/${seg}`)).toBe(true);
          expect(isSafeBlockHref(`http://${dnsHost}.example.org/${seg}`)).toBe(true);
          expect(isSafeBlockHref(`mailto:${seg}@${dnsHost}.example.org`)).toBe(true);
          expect(isSafeImageId(seg)).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Prototype-safe localized resolution
    fc.assert(
      fc.property(prototypeKeyArb, safeIdArb(1, 8), (protoKey, enVal) => {
        expect(resolveLocalized({ en: enVal }, protoKey)).toEqual({
          value: enVal,
          locale: "en",
        });
      }),
      { numRuns: 10 },
    );
  });

  it("ServerMarkdown and markdownUrlTransform strip raw HTML, dangerous href schemes, and external img src", () => {
    const markdownBlockedUrlArb = fc.oneof(
      fc.constantFrom(
        "javascript:alert(1)",
        "jAvAsCrIpT:alert(1)",
        "JAVASCRIPT:void(0)",
        "java\tscript:alert(1)",
        "java\nscript:alert(1)",
        "\u0001javascript:alert(1)",
        "\u0085javascript:alert(1)",
        "vbscript:msgbox(1)",
        "data:text/html,<script>alert(1)</script>",
        "file:///etc/passwd",
        "blob:https://evil.example/uuid",
        "irc://irc.evil.example/chan",
        "xmpp:attacker@evil.example",
      ),
      fc
        .tuple(
          fc.constantFrom("//", "/\\", "\\/", "\\\\", "///"),
          safeIdArb(2, 12),
        )
        .map(([prefix, host]) => `${prefix}${host}.evil.example/path`),
    );

    fc.assert(
      fc.property(markdownBlockedUrlArb, (badUrl) => {
        expect(markdownUrlTransform(badUrl, "href")).toBe("");
        expect(markdownUrlTransform(badUrl, "src")).toBe("");
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.constantFrom(
          "https://evil.example/pixel.png",
          "http://evil.example/a.jpg",
          "//evil.example/a.jpg",
          "/\\evil.example/a.jpg",
          "/api/images/a\\b.png",
          "data:image/svg+xml,<svg onload=alert(1)>",
        ),
        (badImg) => {
          expect(markdownUrlTransform(badImg, "src")).toBe("");
        },
      ),
      { numRuns: 12 },
    );

    const adversarialMarkdownArb = fc
      .tuple(
        fc.constantFrom(
          "javascript:alert(1)",
          "jAvAsCrIpT:alert(1)",
          "vbscript:msgbox(1)",
          "data:text/html,<script>alert(1)</script>",
          "//evil.example/phish",
          "/\\evil.example/phish",
        ),
        fc.constantFrom(
          "<script>alert(1)</script>",
          "<img src=x onerror=alert(1)>",
          "<svg onload=alert(1)></svg>",
          "<iframe src='https://evil.example'></iframe>",
        ),
        safeIdArb(1, 10),
      )
      .map(
        ([badUrl, rawHtml, label]) =>
          `# ${label}\n\n${rawHtml}\n\n[Click ${label}](${badUrl})\n\n![Pic](https://evil.example/${label}.png)\n\n[Safe](/signup?src=${label})`,
      );

    fc.assert(
      fc.property(adversarialMarkdownArb, (md) => {
        const html = renderToStaticMarkup(createElement(ServerMarkdown, null, md));
        assertSafeRenderedHtml(html);
        // Every surviving <a href> and <img src> must resolve strictly to our own origin (never evil.example or executable schemes).
        for (const tag of extractHtmlTags(html)) {
          for (const attr of ["href", "src"] as const) {
            const val = tag.attrs.get(attr);
            if (val !== undefined) {
              const resolved = new URL(val, "https://school.example");
              expect(resolved.origin).toBe("https://school.example");
            }
          }
        }
        // Safe signup link is shortened consistently
        expect(html).toContain('href="/tutee?src=');
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ===========================================================================
// Cluster 5: PDF Font Selection & Surrogate-Safe QR URL Line Wrapping
// ===========================================================================
describe("Cluster 5: PDF CJK/astral font selection & surrogate-safe QR URL wrapping", () => {
  it("HAS_CJK & fontFor select Noto-SC for BMP and Extension B+ CJK and Geist variants for pure Latin/ASCII/emoji", () => {
    const weights: FontWeight[] = ["regular", "medium", "semibold", "bold", "mono"];

    fc.assert(
      fc.property(
        fc.constantFrom(...CJK_SAMPLES),
        safeIdArb(0, 10),
        fc.constantFrom(...weights),
        (cjk, ascii, weight) => {
          const mixed = `${ascii}${cjk}${ascii}`;
          expect(HAS_CJK.test(mixed)).toBe(true);
          expect(fontFor(mixed, weight)).toBe("Noto-SC");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const nonCjkArb = fc
      .array(
        fc.oneof(
          fc.constantFrom("a", "Z", "0", "-", "_", " ", "é", "ñ", "ü", "α", "Ω"),
          fc.constantFrom(...EMOJI_SAMPLES),
          fc.constantFrom(...BIDI_CONTROLS),
          fc.constantFrom(...C0_AND_C1_CONTROLS),
        ),
        { minLength: 0, maxLength: 16 },
      )
      .map((parts) => parts.join(""));

    fc.assert(
      fc.property(nonCjkArb, fc.constantFrom(...weights), (text, weight) => {
        expect(HAS_CJK.test(text)).toBe(false);
        expect(fontFor(text, weight)).toBe(FONT_NAME[weight]);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("publicQrUrlLines preserves lossless concatenation, <=32 bounds, well-formed UTF-16 (no split surrogate pairs), and linear speed", () => {
    const urlLikeArb = fc.oneof(
      fc.constant(""),
      adversarialUnicodeArb(0, 60),
      fc
        .tuple(safeIdArb(4, 40), safeIdArb(4, 40), fc.constantFrom("🎓", "𠮷", "abc"))
        .map(([a, b, tail]) => `https://${a}.${b}.example.edu/${"x".repeat(11)}${tail}end`),
    );

    fc.assert(
      fc.property(urlLikeArb, (url) => {
        const lines = publicQrUrlLines(url);
        expect(lines.join("")).toBe(url);
        if (url === "") {
          expect(lines).toEqual([]);
        } else {
          for (const line of lines) {
            expect(line.length).toBeGreaterThanOrEqual(1);
            expect(line.length).toBeLessThanOrEqual(32);
            expect(isWellFormedUtf16(line)).toBe(true);
          }
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Explicit surrogate-straddling boundary regression (index 31..32)
    const straddling = `https://example.org/${"a".repeat(11)}🎓b`;
    const wrapped = publicQrUrlLines(straddling);
    expect(wrapped.join("")).toBe(straddling);
    expect(wrapped.every(isWellFormedUtf16)).toBe(true);

    // Linear-time bound on 10,000-character input
    const huge = `https://example.edu/${"a".repeat(10_000)}`;
    const t0 = performance.now();
    const hugeLines = publicQrUrlLines(huge);
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(hugeLines.join("")).toBe(huge);
  });
});

// ===========================================================================
// Cluster 6: Identity, Name Policy, Username, Email & Contact Preferences
// ===========================================================================
describe("Cluster 6: Identity, name policy, username, email & contact-preference adversarial invariants", () => {
  it("latinName & personNameSchema reject NUL bytes, mixed-script homoglyphs, bidi/ZW chars, and resist pathological ReDoS strings", () => {
    const badLatinArb = fc.oneof(
      // Cyrillic/Greek homoglyphs mixed with Latin
      safeIdArb(1, 6).map((s) => `${s.replace(/[^a-zA-Z]/g, "a")}а`), // Cyrillic a
      safeIdArb(1, 6).map((s) => `${s.replace(/[^a-zA-Z]/g, "a")}ο`), // Greek o
      fc.constantFrom(...CJK_SAMPLES).map((c) => `Alex ${c}`),
      fc.constantFrom(...BIDI_CONTROLS, ...ZERO_WIDTH_AND_FORMAT).map((c) => `Al${c}ex`),
      fc.constantFrom(...C0_AND_C1_CONTROLS).map((c) => `Al${c}ex`),
      fc.constantFrom("Alex123", "Alex<script>", "Alex\u0000Smith", "a".repeat(101)),
    );

    fc.assert(
      fc.property(badLatinArb, (bad) => {
        expect(latinName.safeParse(bad).success).toBe(false);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Optional person name fields reject NUL bytes and respect length bounds
    const optSchema = z.object(optionalPersonNameFields);
    fc.assert(
      fc.property(
        fc.constantFrom("firstName" as const, "lastName" as const, "preferredName" as const, "alternativeNames" as const),
        safeIdArb(0, 10),
        safeIdArb(0, 10),
        (field, left, right) => {
          expect(optSchema.safeParse({ [field]: `${left}\u0000${right}` }).success).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Valid accented Latin names (NFC and NFD) are accepted
    fc.assert(
      fc.property(
        fc.constantFrom("Élodie", "José-María", "O’Neill", "François", "Søren", "e\u0301lodie"),
        (valid) => {
          expect(latinName.safeParse(valid).success).toBe(true);
          expect(personNameSchema.safeParse({ firstName: valid, lastName: valid }).success).toBe(true);
          expect(fullPersonName({ firstName: valid, lastName: valid })).toBe(`${valid} ${valid}`);
        },
      ),
      { numRuns: 10 },
    );

    // Linear-time check against pathological separator/Latin repetitions (ReDoS guard)
    const pathological = `${"a-".repeat(25_000)}!`;
    const t0 = performance.now();
    expect(latinName.safeParse(pathological).success).toBe(false);
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  it("nameFieldPolicies, normalizeNewNames, missingPersonNames, hasDisplayableName & personNameEdit uphold privacy and immutability", () => {
    const stateArb = fc.constantFrom("hidden" as const, "optional" as const, "required" as const);
    const statesArb = fc.record({
      firstName: stateArb,
      lastName: stateArb,
      preferredName: stateArb,
      alternativeNames: stateArb,
    });
    const draftArb = fc.record({
      firstName: adversarialUnicodeArb(0, 8),
      lastName: adversarialUnicodeArb(0, 8),
      preferredName: adversarialUnicodeArb(0, 8),
      alternativeNames: adversarialUnicodeArb(0, 8),
    });

    fc.assert(
      fc.property(draftArb, statesArb, (draft, states) => {
        const snapshot = { ...draft };
        const normalized = normalizeNewNames(draft, states);
        // Never mutates caller input
        expect(draft).toEqual(snapshot);
        // Hidden fields are always stripped to ""
        for (const key of NAME_FIELD_KEYS) {
          if (states[key] === "hidden") expect(normalized[key]).toBe("");
        }
        // Missing fields are identical before and after normalization
        expect(missingPersonNames(normalized, states)).toEqual(
          missingPersonNames(draft, states),
        );
        // If every field is hidden and not legacy, never displayable
        if (NAME_FIELD_KEYS.every((k) => states[k] === "hidden")) {
          expect(
            hasDisplayableName({ ...draft, legacyName: "Legacy", legacyIdentity: true }, states, true, true),
          ).toBe(false);
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Malformed / prototype-polluted policy blobs always normalize cleanly for every role
    fc.assert(
      fc.property(
        fc.oneof(fc.anything(), prototypeKeyArb.map((k) => ({ [k]: { firstName: "hidden" } }))),
        (raw) => {
          const policies = nameFieldPolicies(raw);
          for (const role of NAME_ACCOUNT_TYPES) {
            for (const key of NAME_FIELD_KEYS) {
              expect(["hidden", "optional", "required"]).toContain(policies[role][key]);
            }
          }
          expect(NAME_ACCOUNT_TYPES).toContain(
            nameAccountType(typeof raw === "string" ? raw : undefined, "STUDENT"),
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // personNameEdit preserves unsplit legacy identity only when Latin parts are unchanged
    const empty = nameDraft();
    expect(personNameEdit({ ...empty, alternativeNames: "中文" }, empty, "Legacy").preserved).toBe(true);
    expect(unsplitLegacyName({ legacyName: null, name: "u1", username: "u1" })).toBeNull();
    expect(DEFAULT_NAME_FIELDS.firstName).toBe("required");
  });

  it("defaultUsername & usernameCandidates always satisfy accountUsernameSchema across adversarial Unicode and non-finite/fractional gradYears", () => {
    const gradYearArb = fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.constant(Number.NEGATIVE_INFINITY),
      fc.double({ min: -10_000, max: 10_000 }),
      fc.integer({ min: -5000, max: 9999 }),
    );

    fc.assert(
      fc.property(
        adversarialUnicodeArb(0, 20),
        adversarialUnicodeArb(0, 20),
        gradYearArb,
        fc.option(adversarialUnicodeArb(0, 20), { nil: undefined }),
        (first, last, gradYear, preferred) => {
          const handle = defaultUsername(first, last, gradYear, preferred);
          expect(accountUsernameSchema.safeParse(handle).success).toBe(true);
          expect(handle.length).toBeGreaterThanOrEqual(1);
          expect(handle.length).toBeLessThanOrEqual(USERNAME_MAX_LENGTH);

          // First 35 collision candidates must all be strictly unique and schema-valid.
          const gen = usernameCandidates(handle);
          const batch = Array.from({ length: 35 }, () => gen.next().value as string);
          expect(new Set(batch).size).toBe(batch.length);
          for (const candidate of batch) {
            expect(accountUsernameSchema.safeParse(candidate).success).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // usernameSlug always emits strict lowercase ASCII alphanumeric
    fc.assert(
      fc.property(adversarialUnicodeArb(0, 30), (raw) => {
        expect(usernameSlug(raw)).toMatch(/^[a-z0-9]*$/);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isValidEmailAddress rejects header/control/bidi injections and runs in bounded linear time; emailLocale stays strictly in {en, zh}", () => {
    const badEmailArb = fc.oneof(
      fc.constantFrom(
        "user@school.edu\r\nBcc: evil@attacker.test",
        "user@school.edu\nSubject: Hijack",
        "user\u0000@school.edu",
        "user@school.edu\u0000",
        "user\u202e@school.edu",
        "user\u200b@school.edu",
        "user name@school.edu",
        "user@localhost",
        "@school.edu",
        "user@",
      ),
      adversarialUnicodeArb(1, 12).map((s) => `${s}\r\n@school.edu`),
    );

    fc.assert(
      fc.property(badEmailArb, (email) => {
        expect(isValidEmailAddress(email)).toBe(false);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Pathological oversized input must not exhibit ReDoS
    const t0 = performance.now();
    expect(isValidEmailAddress(`${"a.".repeat(10_000)}@example.com`)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(1_000);

    // Email locale normalization & header parsing
    fc.assert(
      fc.property(
        fc.oneof(adversarialUnicodeArb(0, 12), prototypeKeyArb),
        (cookieVal) => {
          const normalized = normalizeEmailLocale(cookieVal);
          expect(normalized === "en" || normalized === "zh").toBe(true);
          expect(emailText(normalized, { en: "EN", zh: "ZH" })).toBe(
            normalized === "zh" ? "ZH" : "EN",
          );
          // Safe HTTP header value (strip CR/LF/NUL which Headers rejects by spec)
          const safeCookie = cookieVal.replace(/[\r\n\u0000-\u001f\u007f-\uffff]/g, "");
          const fromHdr = emailLocaleFromHeaders(
            new Headers({ cookie: `a=1; NEXT_LOCALE=${safeCookie}; b=2` }),
          );
          expect(fromHdr === "en" || fromHdr === "zh").toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("contact-preference handles Unicode case-folding length expansion (İ -> i\\u0307), fullwidth digits, negations, and linear regex speed", () => {
    const unicodeLabelsArb = fc.record({
      email: fc.constantFrom("İletişim", "İİ", "Email", "Correo electrónico", "邮箱"),
      text: fc.constantFrom("İleti", "Text / SMS", "短信"),
      call: fc.constantFrom("İrtibat", "Phone Call", "电话"),
    });

    fc.assert(
      fc.property(
        unicodeLabelsArb,
        fc.constantFrom("email" as const, "text" as const, "call" as const),
        fc.option(
          fc
            .string({
              unit: fc.constantFrom(
                ..."abcdefghijklmnopqrstuvwxyz0123456789 ".split(""),
              ),
              minLength: 1,
              maxLength: 20,
            })
            // Prefix with a neutral non-preset lead word so random notes never collide with
            // built-in preset prefixes ("sms", "text", "call", "email", "phone", etc.).
            .map((suffix) => `after 4pm ${suffix.trim()}`.trim()),
          { nil: "" },
        ),
        (labels, method, note) => {
          const applied = applyContactMethodPreset(note, method, labels);
          expect(detectContactMethodPreset(applied, labels)).toBe(method);
          // Switching to "other" strips the preset prefix cleanly without slicing off the note
          expect(applyContactMethodPreset(applied, "other", labels)).toBe(note);
          // Lowercased Unicode form also round-trips cleanly
          expect(detectContactMethodPreset(applied.toLowerCase(), labels)).toBe(method);
          expect(applyContactMethodPreset(applied.toLowerCase(), "other", labels)).toBe(
            note.toLowerCase(),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Fullwidth & ASCII digit extraction + report contact non-duplication
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 7, maxLength: 11 }),
        fc.boolean(),
        (digits, fullwidth) => {
          const ascii = digits.join("");
          const rendered = fullwidth
            ? digits.map((d) => String.fromCharCode(0xff10 + d)).join("-")
            : ascii;
          expect(extractPhoneDigits(rendered)).toBe(ascii);
          expect(contactPreferenceMissingPhone(`text ${rendered}`, "")).toBe(false);
          const summary = formatSignupReportContact({
            preferredContact: "text me",
            phone: rendered,
            email: "s@school.edu",
          });
          expect(extractPhoneDigits(summary)).toContain(ascii);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Bounded linear regex performance on long repeated negated phrases
    const longNegated = `don't ${"call or text ".repeat(500)}email me`;
    const t0 = performance.now();
    expect(contactMentionsPhoneMethod(longNegated)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(1_000);
  });
});

// ===========================================================================
// Cluster 7: Course Import/Catalogue, Policy/Event/Branding & Help Geometry
// ===========================================================================
describe("Cluster 7: Course import/catalogue, policy/event/branding & help search/geometry invariants", () => {
  it("parseCourseImport enforces MAX_IMPORT_BYTES, level length <=120, and BOM tolerance", () => {
    // Reject >1 MiB payload at parser boundary
    const oversized = `{"groups":[{"name":"Math","offerings":[{"baseName":"${"a".repeat(MAX_IMPORT_BYTES)}","level":null}]}]}`;
    expect(() => parseCourseImport(oversized)).toThrow(/1 MiB/);

    // Reject oversized level name (>120 chars)
    expect(
      courseImportInput.safeParse({
        groups: [
          {
            name: "Math",
            offerings: [{ baseName: "Calculus", level: "L".repeat(121) }],
          },
        ],
      }).success,
    ).toBe(false);

    // Round-trip valid Unicode course names with optional BOM
    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(2, 20), { minLength: 1, maxLength: 5 }),
        fc.boolean(),
        (groupNames, withBom) => {
          const payload = {
            groups: groupNames.map((name, i) => ({
              name: `${name} 课程`,
              offerings: [
                { baseName: `${name} Base`, level: `Level-${i}` },
                { baseName: `${name} Regular`, level: null },
              ],
            })),
          };
          const json = `${withBom ? "\uFEFF" : ""}${JSON.stringify(payload)}`;
          const parsed = parseCourseImport(json);
          expect(parsed.groups).toHaveLength(groupNames.length);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("sortCourseChoices is permutation-invariant & non-mutating; inheritedSubjectIds isolates groups and active levels", () => {
    const levels = [
      { id: "reg", rank: 0, prefix: "" },
      { id: "hon", rank: 1, prefix: "Honors" },
      { id: "ap", rank: 2, prefix: "AP" },
    ];
    const subjectsArb = fc
      .uniqueArray(safeIdArb(2, 10), { minLength: 1, maxLength: 10 })
      .chain((ids) =>
        fc.tuple(
          ...ids.map((id) =>
            fc
              .tuple(
                safeIdArb(2, 12),
                fc.option(fc.constantFrom(...levels), { nil: null }),
              )
              .map(([base, level]) => ({
                id,
                baseName: base,
                name: courseName(base, level?.prefix ?? ""),
                level,
              })),
          ),
        ),
      );

    fc.assert(
      fc.property(
        subjectsArb,
        fc.array(fc.integer(), { minLength: 10, maxLength: 10 }),
        (subjects, keys) => {
          const permuted = permuteWithKeys(subjects, keys);
          const before = structuredClone(subjects);
          const sortedA = sortCourseChoices(subjects, levels).map((s) => s.id);
          const sortedB = sortCourseChoices(permuted, levels).map((s) => s.id);
          expect(sortedA).toEqual(sortedB);
          expect(subjects).toEqual(before);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // inheritedSubjectIds never crosses groups or includes inactive levels/offerings
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5 }),
        fc.boolean(),
        fc.boolean(),
        (sourceRank, candActive, candLevelActive) => {
          const source = {
            id: "src",
            groupId: "g1",
            active: true,
            level: { id: `l-${sourceRank}`, rank: sourceRank, name: "Src", active: true },
          };
          const lowerSameGroup = {
            id: "low",
            groupId: "g1",
            active: candActive,
            level: { id: "l-low", rank: sourceRank - 1, name: "Low", active: candLevelActive },
          };
          const otherGroup = {
            id: "other",
            groupId: "g2",
            active: true,
            level: { id: "l-0", rank: 0, name: "Other", active: true },
          };
          const inherited = inheritedSubjectIds(source, [source, lowerSameGroup, otherGroup]);
          expect(inherited).toContain("src");
          expect(inherited).not.toContain("other");
          expect(inherited.includes("low")).toBe(candActive && candLevelActive);
          expect(isActiveCourseSubject(lowerSameGroup)).toBe(candActive && candLevelActive);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("policyEvidence, eventTitle, resolveBranding, aboutContent & privacyPolicy fail closed on adversarial/prototype inputs", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.anything(), prototypeKeyArb),
        prototypeKeyArb,
        (rawSnapshot, protoKey) => {
          const docs = policySnapshotDocuments(rawSnapshot);
          expect(Array.isArray(docs)).toBe(true);
          expect(localizedSnapshot(docs, protoKey)).toBe(
            docs.find((d) => d.locale === protoKey) ??
              docs.find((d) => d.locale === "en") ??
              docs[0],
          );
          expect(policyActionTarget("tutee-policy", "v1")).toBe("v1");
          expect(policyActionTarget("tutor-policy", "v1")).toBe("tutor-policy:v1");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    expect(
      applicablePolicySlugs({
        studentId: "s1",
        tutorId: "t1",
        tutorAccessRevoked: true,
      }),
    ).toEqual(["tutee-policy"]);

    // eventTitle never leaks raw operation/entity/kind strings when not in translator catalog
    const authored = new Map<string, string>([
      ["eventTitles.ACTION", "Action"],
      ["eventTitles.DECISION", "Decision"],
      ["eventTitles.SUBMISSION", "Submission"],
      ["eventTitles.CANCELLATION", "Cancellation"],
      ["eventTitles.REVERSAL", "Reversal"],
      ["eventTitles.ATTEMPT", "Attempt"],
    ]);
    const t = Object.assign((key: string) => authored.get(key) ?? "MISSING", {
      has: (key: string) => authored.has(key),
    });
    fc.assert(
      fc.property(
        safeIdArb(6, 16),
        safeIdArb(6, 16),
        safeIdArb(6, 16),
        (op, kind, entity) => {
          const title = eventTitle(t, { operation: op, kind, entity });
          expect(title).toBe("Action");
          expect(title).not.toContain(op);
          expect(title).not.toContain(entity);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Branding strictly allows only its 5 keys; about/privacy fall back to en for unknown/prototype locales
    const branding = resolveBranding({
      APP_TITLE: "   ",
      ORG_NAME: "",
      SUPPORT_EMAIL: " help@school.edu ",
    });
    expect(Object.keys(branding).sort()).toEqual([
      "APP_TITLE",
      "ORG_NAME",
      "PROGRAM_TERM_LABEL",
      "SUPPORT_EMAIL",
      "TEAM_TITLE",
    ]);
    expect(branding.ORG_NAME).toBe(branding.APP_TITLE);
    expect(branding.SUPPORT_EMAIL).toBe("help@school.edu");
    expect(getAboutContent("__proto__").lang).toBe("en");
    expect(getPrivacyPolicy("constructor").lang).toBe("en");
    expect(layoutSchema.safeParse(buildStarterAboutBlocks()).success).toBe(true);
  });

  it("buildHelpSearchText normalizes NFKC/fullwidth/ligatures; annotation geometry never returns -Infinity/NaN and upholds geometric invariants", () => {
    const article: HelpArticle = {
      slug: "test-guide",
      audience: "public",
      title: { en: "ＡＰ ﬁle 𠮷", zh: "ＡＰ 輔導 𠮷" },
      summary: { en: "Summary", zh: "摘要" },
      route: "/help",
      prerequisites: [{ en: "Prereq", zh: "前提" }],
      steps: [
        {
          title: { en: "Step 1", zh: "步骤 1" },
          body: { en: "Body", zh: "内容" },
          focus: { en: "Focus", zh: "重点" },
        },
      ],
      expected: { en: "Done", zh: "完成" },
      explanation: [{ en: "Why", zh: "原因" }],
      troubleshooting: [{ problem: { en: "Err", zh: "错" }, solution: { en: "Fix", zh: "修" } }],
      sources: [],
      covers: ["test"],
    };
    const enBlob = buildHelpSearchText(article, "en");
    const zhBlob = buildHelpSearchText(article, "zh");
    expect(enBlob).toContain("ap file");
    expect(enBlob).toContain("𠮷");
    expect(zhBlob).toContain("ap");

    // measurePillMetrics & wrapLabel: ALWAYS finite & positive, even on empty/whitespace/emoji/CJK/Zalgo
    fc.assert(
      fc.property(
        fc.oneof(fc.constant(""), fc.constant("   \t\n "), adversarialUnicodeArb(0, 40)),
        fc.integer({ min: 320, max: 2400 }),
        fc.integer({ min: 240, max: 1600 }),
        (text, frameW, frameH) => {
          const metrics = measurePillMetrics(text, frameW, frameH);
          expect(Number.isFinite(metrics.labelWidth)).toBe(true);
          expect(Number.isFinite(metrics.labelHeight)).toBe(true);
          expect(metrics.labelWidth).toBeGreaterThan(0);
          expect(metrics.labelHeight).toBeGreaterThan(0);
          expect(metrics.labelWidth).toBeLessThanOrEqual(
            Math.min(frameW - metrics.margin * 2, Math.max(200, frameW * 0.48)) + 1e-9,
          );
          // wrapLabel preserves every non-whitespace character
          const wrapped = wrapLabel(text, 120, 18);
          expect(wrapped.join("").replace(/\s+/gu, "")).toBe(text.replace(/\s+/gu, ""));
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Geometric invariants: overlapArea symmetry & non-negativity, distanceToRect zero inside, segmentCrossesRect endpoint symmetry
    const rectArb = fc.record({
      x: fc.integer({ min: -500, max: 500 }),
      y: fc.integer({ min: -500, max: 500 }),
      width: fc.integer({ min: 1, max: 400 }),
      height: fc.integer({ min: 1, max: 400 }),
    });
    const ptArb = fc.record({
      x: fc.integer({ min: -600, max: 1000 }),
      y: fc.integer({ min: -600, max: 1000 }),
    });

    fc.assert(
      fc.property(rectArb, rectArb, ptArb, ptArb, (a, b, p1, p2) => {
        const ab = overlapArea(a, b);
        const ba = overlapArea(b, a);
        expect(ab).toBeGreaterThanOrEqual(0);
        expect(ab).toBe(ba);
        expect(overlapArea(a, a)).toBe(a.width * a.height);

        const center = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
        expect(distanceToRect(center, a)).toBe(0);
        expect(distanceToRect(p1, a)).toBeGreaterThanOrEqual(0);
        expect(segmentCrossesRect(p1, p2, a)).toBe(segmentCrossesRect(p2, p1, a));
        expect(segmentCrossesRect(center, p1, a)).toBe(true);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Lone-surrogate resilience: sanitizers must never crash or bypass checks on lone UTF-16 surrogates
    const loneSurrogateArb = fc
      .tuple(
        fc.constantFrom("", "=", "javascript:", "/admin/"),
        fc.constantFrom("\uD800", "\uDBFF", "\uDC00", "\uDFFF"),
        safeIdArb(0, 6),
      )
      .map(([a, s, b]) => `${a}${s}${b}`);

    fc.assert(
      fc.property(loneSurrogateArb, (weird) => {
        expect(() => toCsv([[weird]])).not.toThrow();
        expect(() => escapeHtml(weird)).not.toThrow();
        expect(accountUsernameSchema.safeParse(defaultUsername(weird, weird, 2028)).success).toBe(true);
        expect(typeof isSafeBlockHref(weird)).toBe("boolean");
        expect(returnDestination(weird).startsWith("/")).toBe(true);
        expect(publicQrUrlLines(weird).join("")).toBe(weird);
        expect(typeof fontFor(weird)).toBe("string");
        expect(Number.isFinite(measurePillMetrics(weird, 800, 600).labelWidth)).toBe(true);
        expect(isValidEmailAddress(weird)).toBe(false);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("getDisplayCallouts deduplicates NFKC-equivalent labels & targets; tutoring-policy revisions are permutation-invariant", () => {
    const shot: HelpScreenshot = {
      id: "dedupe-test",
      file: "dedupe-test.en.jpg",
      route: "/help",
      locale: "en",
      capturedAt: "2026-12-01T00:00:00Z",
      viewport: { width: 1280, height: 800 },
      role: "PUBLIC",
      sha256: "a".repeat(64),
      callouts: [
        { bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 }, label: { en: "Save!", zh: "保存！" } },
        { bounds: { x: 0.1, y: 0.3, width: 0.2, height: 0.1 }, label: { en: "ＳＡＶＥ", zh: "保存" } },
        { bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 }, label: { en: "Different", zh: "不同" } },
        { bounds: { x: 0.5, y: 0.5, width: 0.2, height: 0.1 }, label: { en: "Hidden", zh: "隐藏" }, omitFromGuide: true },
      ],
    };
    const step = { title: { en: "T", zh: "标" }, body: { en: "B", zh: "正" } };
    expect(getDisplayCallouts(step, shot, "en")).toHaveLength(1);
    expect(getDisplayCallouts(step, shot, "zh")).toHaveLength(1);

    // tutoring-policy: permutation invariance over revision history and strict effectiveAt < startsAt
    const revArb = fc.record({
      id: fc.bigInt({ min: 1n, max: 10_000n }),
      date: isoDateKeyArb,
      endDate: isoDateKeyArb,
      active: fc.boolean(),
      schedulingEffect: fc.constantFrom("PAUSE_REGULAR", "NONE"),
      effectiveAt: boundedDateArb,
    }).map((r) => (r.date <= r.endDate ? r : { ...r, date: r.endDate, endDate: r.date }));

    fc.assert(
      fc.property(
        isoDateKeyArb,
        boundedDateArb,
        fc.array(revArb, { minLength: 0, maxLength: 10 }),
        fc.array(fc.integer(), { minLength: 10, maxLength: 10 }),
        (date, startsAt, revisions, keys) => {
          const permuted = permuteWithKeys(revisions, keys);
          expect(isRegularTutoringPausedAt(date, startsAt, revisions)).toBe(
            isRegularTutoringPausedAt(date, startsAt, permuted),
          );
          expect(tutoringPauseSemanticRanges(revisions)).toEqual(
            tutoringPauseSemanticRanges(permuted),
          );
          expect(isRegularTutoringPaused(date, revisions)).toBe(
            isRegularTutoringPaused(date, permuted),
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});
