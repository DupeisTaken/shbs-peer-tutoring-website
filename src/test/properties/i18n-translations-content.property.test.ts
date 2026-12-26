import * as fc from "fast-check";
import path from "node:path";
import type { Session } from "next-auth";
import { TRPCError } from "@trpc/server";
import { describe, expect, it, vi } from "vitest";
import {
  CUSTOM_LOCALE_CODE_PATTERN,
  DEFAULT_ENABLED_LOCALES,
  DEFAULT_LOCALE,
  LOCALE_LABELS,
  LOCALES,
  isDefaultEnabledLocale,
  isLocale,
  isValidCustomLocaleCode,
  isValidIntlLocale,
  localeDirection,
  resolveActiveLocale,
} from "~/i18n/config";
import {
  getMessageFallback,
  missingKeyPlaceholder,
  onIntlError,
} from "~/i18n/fallback";
import type { AbstractIntlMessages } from "next-intl";
import { applyClientMessageOverrides } from "~/i18n/apply-overrides";
import {
  ACCOUNT_REVIEW_CLIENT_MESSAGE_NAMESPACES,
  ADMIN_ONLY_CLIENT_MESSAGE_NAMESPACES,
  pickAccountReviewClientMessages,
  pickSignedInClientMessages,
} from "~/i18n/public-namespaces";
import { mergeLanguages, type StoredLanguage } from "~/server/i18n/languages";
import {
  getCachedMessageOverrides,
  invalidateMessageOverridesCache,
  readCachedMessageOverrides,
  setCachedMessageOverrides,
  setMessageOverridesCacheEnabledForTest,
  type MessageOverrideRow,
} from "~/server/i18n/message-overrides-cache";
import {
  invalidateHomeCache,
  readCachedHomeData,
  setHomeCacheEnabledForTest,
} from "~/server/home/cache";
import {
  databaseScope,
  isTranslationPublication,
  translationPublicationScope,
} from "~/server/db-scope";
import type { TransactionDb } from "~/server/transactions";
import { translationMessageCompatibility } from "~/lib/translation-message-contract";
import {
  interfaceMessageBases,
  validateInterfaceMessage,
} from "~/server/i18n/interface-message-validation";
import { translationAccess } from "~/lib/translation-access";
import {
  TRANSLATION_OPERATIONS,
  translationIntentEnvelope,
  translationIntentReference,
  type TranslationIntentMode,
  type TranslationOperation,
  type TranslationReceiptResult,
} from "~/lib/translation-intent";
import { translationIntentInputHash } from "~/server/translation-intents";
import {
  TRANSLATION_INTENT_STORAGE_KEY,
  createTranslationIntentClient,
  isTranslationIntentUnresolved,
  parseTranslationIntentReceipt,
  type TranslationIntentClient,
  type TranslationIntentMetadata,
} from "~/lib/translation-intent-client";
import {
  TRANSLATION_BASELINE,
  visibleTranslationPayload,
} from "~/server/translation-destination";
import { parseTranslationReviewDecision } from "~/server/translation-review-preflight";
import { captureTranslationReviewAuthority } from "~/server/translation-review-authority";
import { pageTitleReference } from "~/lib/page-title-reference";
import {
  DEFAULT_LAYOUT,
  isSafeBlockHref,
  isSafeImageId,
  layoutSchema,
  pickLocalized,
  resolveLocalized,
  type Block,
  type LeafBlock,
} from "~/lib/page-blocks";
import {
  GLOBAL_LOCALE,
  HOME_FIELDS,
  HOME_FIELD_KEYS,
  applyHomeVars,
  isHomeFieldKey,
  storageLocale,
} from "~/server/home/content";
import { landingDefault } from "~/server/home/defaults";
import { slugify } from "~/server/home/slugs";
import {
  detectImageMimeType,
  isActiveDirectUploadHomeEditor,
  isActiveHomeEditorRecord,
  isAllowedImageType,
  type HomeEditorRecord,
} from "~/server/home/images";
import { parseNewsPublishedAt } from "~/server/api/routers/home";
import { overlayPendingStringDrafts } from "~/server/api/routers/localization";
import { parseLandingEditorView } from "~/lib/landing-editor-view";
import {
  resolveSignedInLandingLinks,
  resolveSignedInLink,
  type SignedInLandingAccount,
  type SignedInLandingLinkLabels,
} from "~/lib/signed-in-landing-links";
import { shortSignupHref } from "~/lib/public-signup-links";
import { portalAccess } from "~/lib/portal-access";
import { programDateKey } from "~/lib/program-time";
import { APP_TITLE } from "~/server/branding";
import {
  buildStarterAboutBlocks,
  buildStarterAboutTitle,
  getAboutContent,
} from "~/lib/about-content";
import {
  PRIVACY_POLICY_UPDATED,
  getPrivacyPolicy,
} from "~/lib/privacy-policy";
import { DEFAULT_BRANDING, resolveBranding } from "~/lib/branding-config";
import { THEMES, isTheme } from "~/lib/theme";
import {
  DEFAULT_EMAIL_LOCALE,
  emailLocaleFromHeaders,
  normalizeEmailLocale,
} from "~/lib/email-locale";
import { eventTitle } from "~/lib/event-title";
import { helpAccess, type HelpAccessAccount } from "~/lib/help/access";
import { validatePublishedCaptureRoute } from "~/lib/help/capture-route";
import {
  encodeWithinBudget,
  resolveHelpImageBudget,
} from "~/lib/help/image-budget";
import type { HelpCallout, HelpLocale, HelpStep } from "~/lib/help/types";
import {
  stepForCaptureView,
  validateScreenshotState,
  type HelpScreenshot,
} from "~/lib/help/screenshots";
import { getDisplayCallouts } from "~/lib/help/screenshot-copy";
import {
  layoutHelpCallouts,
  validateHelpCallouts,
} from "~/app/help/screenshot-annotations";
import { screenshotPath } from "~/server/help/assets";
import {
  formatDownloadFilenameStamp,
  pdfImageHeight,
} from "~/server/help/pdf";
import { tuteeViews } from "~/app/student/views";
import type { Role } from "~/server/auth/config";
import {
  PROP_RUNS,
  boundedDateArb,
  createMemoryStorage,
  hexStringArb,
  ianaTimeZoneArb,
  isoDateKeyArb,
  permuteWithKeys,
  prototypeKeyArb,
  reverseObjectKeys,
  safeIdArb,
} from "./helpers";

// ---------------------------------------------------------------------------
// Shared arbitraries for this domain
// ---------------------------------------------------------------------------

const ALL_ROLES = [
  "STUDENT",
  "VIEWER",
  "CREW",
  "TUTOR",
  "COORDINATOR",
  "ADMIN",
  "HEAD",
] as const;

const roleArb: fc.Arbitrary<Role> = fc.constantFrom(...ALL_ROLES);
const localeArb = fc.constantFrom(...LOCALES);
const operationArb = fc.constantFrom(...TRANSLATION_OPERATIONS);
const modeArb: fc.Arbitrary<TranslationIntentMode> = fc.constantFrom(
  "DRAFT",
  "PUBLISH",
);

const lowerAlphaArb = (minLength = 1, maxLength = 8): fc.Arbitrary<string> =>
  fc.string({
    unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz".split("")),
    minLength,
    maxLength,
  });

const slugSegmentArb = (minLength = 1, maxLength = 12): fc.Arbitrary<string> =>
  fc.string({
    unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
    minLength,
    maxLength,
  });

const uuidV4Arb: fc.Arbitrary<string> = fc
  .tuple(
    hexStringArb(8),
    hexStringArb(4),
    hexStringArb(3),
    fc.constantFrom("8", "9", "a", "b"),
    hexStringArb(3),
    hexStringArb(12),
  )
  .map(([a, b, c, variant, d, e]) => `${a}-${b}-4${c}-${variant}${d}-${e}`);

const icuSafeLiteralArb: fc.Arbitrary<string> = fc.string({
  unit: fc.constantFrom(
    ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,!?-:/()".split(
      "",
    ),
  ),
  minLength: 0,
  maxLength: 24,
});

const asciiPrintArb = (minLength = 1, maxLength = 20): fc.Arbitrary<string> =>
  fc.string({
    unit: fc.constantFrom(
      ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.".split(
        "",
      ),
    ),
    minLength,
    maxLength,
  });

const nonBlankTextArb = (minLength = 1, maxLength = 30): fc.Arbitrary<string> => {
  const effectiveMax = Math.max(minLength, maxLength);
  return fc
    .tuple(
      fc.constantFrom(
        ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split(
          "",
        ),
      ),
      fc.string({
        unit: fc.constantFrom(
          ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,!?-:/()".split(
            "",
          ),
        ),
        minLength: Math.max(0, minLength - 1),
        maxLength: Math.max(0, effectiveMax - 1),
      }),
    )
    .map(([head, tail]) => `${head}${tail}`);
};

const RTL_SUBTAGS = [
  "ar",
  "he",
  "fa",
  "ur",
  "ps",
  "sd",
  "ug",
  "yi",
  "dv",
  "ku",
  "ckb",
  "arc",
] as const;

const RTL_SUBTAG_SET = new Set<string>(RTL_SUBTAGS);

function randomizeCase(value: string, bits: readonly boolean[]): string {
  return [...value]
    .map((ch, idx) => (bits[idx] ? ch.toUpperCase() : ch.toLowerCase()))
    .join("");
}

// ===========================================================================
// 1. 8-locale config, RTL direction, fallback, language merging, override
//    cache & full 8-locale catalog ICU-kind parity
// ===========================================================================
describe("i18n config, RTL direction, fallback, language merging, override cache & 8-locale parity (#818, #934, c55875a73 / #632, af0e14213, 7702b3389)", () => {
  it("isLocale and isDefaultEnabledLocale enforce exact membership and default-enabled subset", () => {
    for (const loc of LOCALES) {
      expect(isLocale(loc)).toBe(true);
      expect(LOCALE_LABELS[loc].trim().length).toBeGreaterThan(0);
    }
    for (const loc of DEFAULT_ENABLED_LOCALES) {
      expect(isDefaultEnabledLocale(loc)).toBe(true);
      expect(isLocale(loc)).toBe(true);
    }

    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 20 }),
          prototypeKeyArb,
          localeArb.map((l) => l.toUpperCase()),
          localeArb.map((l) => ` ${l} `),
          fc.constant(undefined),
        ),
        (candidate) => {
          const expectedLocale =
            typeof candidate === "string" &&
            (LOCALES as readonly string[]).includes(candidate);
          expect(isLocale(candidate)).toBe(expectedLocale);
          if (typeof candidate === "string") {
            const expectedDefault = (
              DEFAULT_ENABLED_LOCALES as readonly string[]
            ).includes(candidate);
            expect(isDefaultEnabledLocale(candidate)).toBe(expectedDefault);
            if (expectedDefault) {
              expect(isLocale(candidate)).toBe(true);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isValidIntlLocale, isValidCustomLocaleCode, and resolveActiveLocale prevent Intl RangeError crashes (#973)", () => {
    const digitCharArb = fc.constantFrom(..."0123456789".split(""));
    const alphaCharArb = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz".split(""));
    const alnumCharArb = fc.constantFrom(
      ..."abcdefghijklmnopqrstuvwxyz0123456789".split(""),
    );

    // Valid custom BCP-47 tags matching CUSTOM_LOCALE_CODE_PATTERN
    const validPrimaryArb = lowerAlphaArb(2, 3);
    const validRegionAlphaArb = lowerAlphaArb(2, 2);
    const validRegionNumArb = fc.string({
      unit: digitCharArb,
      minLength: 3,
      maxLength: 3,
    });
    const validScriptArb = lowerAlphaArb(4, 4);
    const validVariantArb = fc.oneof(
      fc
        .tuple(
          digitCharArb,
          fc.string({ unit: alnumCharArb, minLength: 3, maxLength: 3 }),
        )
        .map(([d, rest]) => `${d}${rest}`),
      fc.string({ unit: alnumCharArb, minLength: 5, maxLength: 8 }),
    );
    const validCustomCodeArb = fc.oneof(
      validPrimaryArb,
      fc
        .tuple(
          validPrimaryArb,
          fc.oneof(
            validRegionAlphaArb,
            validRegionNumArb,
            validScriptArb,
            validVariantArb,
          ),
        )
        .map(([primary, subtag]) => `${primary}-${subtag}`),
      fc.constantFrom("pt-br", "zh-hans", "es-419", "zz", "zx", "qaa"),
    );

    // Regex-matching codes that are NOT structurally valid in Intl (e.g. en-1a, xx-00, en-abc, en-a123)
    const regexValidButIntlInvalidSubtagArb = fc.oneof(
      // 2-char containing at least one digit (e.g. 1a, 00, a9)
      fc
        .tuple(alnumCharArb, alnumCharArb)
        .filter(([a, b]) => /\d/.test(a) || /\d/.test(b))
        .map(([a, b]) => `${a}${b}`),
      // 3-char containing at least one letter (neither 2-letter region nor 3-digit UN M.49)
      fc
        .tuple(alnumCharArb, alnumCharArb, alnumCharArb)
        .filter(([a, b, c]) => /[a-z]/.test(a + b + c))
        .map(([a, b, c]) => `${a}${b}${c}`),
      // 4-char starting with a letter and containing at least one digit (neither 4-alpha script nor digit+3 variant)
      fc
        .tuple(
          alphaCharArb,
          fc.string({ unit: alnumCharArb, minLength: 3, maxLength: 3 }),
        )
        .filter(([, tail]) => /\d/.test(tail))
        .map(([head, tail]) => `${head}${tail}`),
    );
    const regexValidButIntlInvalidCodeArb = fc.oneof(
      fc.constantFrom("en-1a", "xx-00", "en-12", "en-abc", "zh-yue", "en-a123"),
      fc
        .tuple(validPrimaryArb, regexValidButIntlInvalidSubtagArb)
        .map(([primary, badSubtag]) => `${primary}-${badSubtag}`),
    );

    // Every built-in locale is accepted and safe in Intl
    for (const loc of LOCALES) {
      expect(isValidIntlLocale(loc)).toBe(true);
      expect(isValidCustomLocaleCode(loc)).toBe(true);
    }

    // Valid custom tags are accepted case-insensitively and never throw in Intl formatters
    fc.assert(
      fc.property(
        validCustomCodeArb,
        fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
        (code, bits) => {
          const mixed = randomizeCase(code, bits);
          expect(CUSTOM_LOCALE_CODE_PATTERN.test(mixed)).toBe(true);
          expect(isValidIntlLocale(mixed)).toBe(true);
          expect(isValidCustomLocaleCode(` ${mixed} `)).toBe(true);
          const stored = mixed.toLowerCase();
          expect(() => new Intl.DateTimeFormat(stored)).not.toThrow();
          expect(() => new Intl.NumberFormat(stored)).not.toThrow();
          expect(() => new Intl.PluralRules(stored)).not.toThrow();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Codes matching the old regex but invalid in BCP-47 / Intl are strictly rejected
    fc.assert(
      fc.property(
        regexValidButIntlInvalidCodeArb,
        fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
        (badCode, bits) => {
          const mixed = randomizeCase(badCode, bits);
          expect(CUSTOM_LOCALE_CODE_PATTERN.test(mixed)).toBe(true);
          expect(isValidIntlLocale(mixed)).toBe(false);
          expect(isValidCustomLocaleCode(mixed)).toBe(false);
          expect(() => new Intl.DateTimeFormat(mixed.toLowerCase())).toThrow(
            RangeError,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // resolveActiveLocale ALWAYS yields an Intl-valid locale, falling back to DEFAULT_LOCALE
    // even when a legacy invalid language code is present in the enabled set
    fc.assert(
      fc.property(
        fc.option(
          fc.oneof(
            validCustomCodeArb,
            regexValidButIntlInvalidCodeArb,
            localeArb,
            prototypeKeyArb,
            fc.string({ maxLength: 16 }),
          ),
          { nil: undefined },
        ),
        fc.array(
          fc.oneof(validCustomCodeArb, regexValidButIntlInvalidCodeArb, localeArb),
          { maxLength: 8 },
        ),
        (requested, enabledList) => {
          const enabled = new Set<string>([DEFAULT_LOCALE, ...enabledList]);
          const resolved = resolveActiveLocale(requested, enabled);
          expect(isValidIntlLocale(resolved)).toBe(true);
          expect(() => new Intl.DateTimeFormat(resolved)).not.toThrow();
          expect(() => new Intl.NumberFormat(resolved)).not.toThrow();
          if (
            requested !== undefined &&
            enabled.has(requested) &&
            isValidIntlLocale(requested)
          ) {
            expect(resolved).toBe(requested);
          } else {
            expect(resolved).toBe(DEFAULT_LOCALE);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("localeDirection classifies RTL primary subtags regardless of casing, whitespace, or region suffix", () => {
    const wsArb = fc.string({
      unit: fc.constantFrom(" ", "\t", "\n"),
      maxLength: 3,
    });
    const suffixArb = fc.option(
      fc
        .tuple(fc.constantFrom("-", "_"), asciiPrintArb(2, 8))
        .map(([sep, tag]) => `${sep}${tag}`),
      { nil: "" },
    );

    fc.assert(
      fc.property(
        fc.constantFrom(...RTL_SUBTAGS),
        fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
        wsArb,
        wsArb,
        suffixArb,
        (subtag, bits, lead, trail, suffix) => {
          const input = `${lead}${randomizeCase(subtag, bits)}${suffix}${trail}`;
          expect(localeDirection(input)).toBe("rtl");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          localeArb,
          lowerAlphaArb(2, 5).filter((s) => !RTL_SUBTAG_SET.has(s)),
          prototypeKeyArb,
        ),
        fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
        wsArb,
        wsArb,
        suffixArb,
        (subtag, bits, lead, trail, suffix) => {
          const input = `${lead}${randomizeCase(subtag, bits)}${suffix}${trail}`;
          expect(localeDirection(input)).toBe("ltr");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("missingKeyPlaceholder is injective and getMessageFallback formats namespaced vs bare keys", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 40 }),
        fc.string({ maxLength: 40 }),
        (a, b) => {
          const pa = missingKeyPlaceholder(a);
          const pb = missingKeyPlaceholder(b);
          expect(pa).toBe(`⟦${a}⟧`);
          expect(pa === pb).toBe(a === b);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.option(fc.string({ maxLength: 24 }), { nil: undefined }),
        fc.string({ minLength: 1, maxLength: 24 }),
        (namespace, key) => {
          const expected = namespace
            ? missingKeyPlaceholder(`${namespace}.${key}`)
            : missingKeyPlaceholder(key);
          expect(getMessageFallback({ namespace, key })).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("onIntlError is silent on MISSING_MESSAGE and never logs raw error message/PII in production", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("production", "development", "test"),
        safeIdArb(6, 20),
        (nodeEnv, piiToken) => {
          const spy = vi
            .spyOn(console, "error")
            .mockImplementation(() => undefined);
          vi.stubEnv("NODE_ENV", nodeEnv);
          try {
            const err = Object.assign(new Error(`PII_${piiToken}`), {
              code: "MISSING_MESSAGE",
            });
            onIntlError(err);
            expect(spy).not.toHaveBeenCalled();
          } finally {
            vi.unstubAllEnvs();
            spy.mockRestore();
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.option(
          fc.constantFrom(
            "FORMATTING_ERROR",
            "INVALID_MESSAGE",
            "ENVIRONMENT_FALLBACK",
            "INSUFFICIENT_PATH",
          ),
          { nil: undefined },
        ),
        safeIdArb(8, 24),
        (code, piiToken) => {
          const spy = vi
            .spyOn(console, "error")
            .mockImplementation(() => undefined);
          vi.stubEnv("NODE_ENV", "production");
          try {
            const secret = `SECRET_PII_${piiToken}`;
            const err = Object.assign(new Error(secret), {
              ...(code !== undefined ? { code } : {}),
              detail: secret,
            });
            onIntlError(err);
            expect(spy).toHaveBeenCalledTimes(1);
            expect(spy).toHaveBeenCalledWith("[i18n] intl error", {
              code: code ?? "UNKNOWN",
            });
            expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
          } finally {
            vi.unstubAllEnvs();
            spy.mockRestore();
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("mergeLanguages guarantees English indelibility, 8-locale completeness, public subsequence, deterministic sort, and zero input mutation", () => {
    const customCodeArb = lowerAlphaArb(3, 6).filter(
      (code) => !(LOCALES as readonly string[]).includes(code),
    );
    const codePoolArb = fc.oneof(localeArb, customCodeArb);
    const storedRowsArb: fc.Arbitrary<StoredLanguage[]> = fc
      .uniqueArray(codePoolArb, { maxLength: 14 })
      .chain((codes) =>
        fc.tuple(
          ...codes.map((code) =>
            fc.record({
              code: fc.constant(code),
              label: nonBlankTextArb(1, 16),
              builtIn: fc.boolean(),
              enabled: fc.boolean(),
              sortOrder: fc.integer({ min: -50, max: 2000 }),
            }),
          ),
        ),
      );

    fc.assert(
      fc.property(
        storedRowsArb,
        fc.array(fc.integer({ min: -1000, max: 1000 }), {
          minLength: 14,
          maxLength: 14,
        }),
        (rows, permKeys) => {
          const snapshot = structuredClone(rows);
          const allManaged = mergeLanguages(rows, { includeDisabled: true });
          const publicOnly = mergeLanguages(rows, { includeDisabled: false });

          // Zero input mutation
          expect(rows).toEqual(snapshot);

          // English indelibility in both manager and public views
          const enManaged = allManaged.find((l) => l.code === DEFAULT_LOCALE);
          const enPublic = publicOnly.find((l) => l.code === DEFAULT_LOCALE);
          expect(enManaged).toBeDefined();
          expect(enManaged?.enabled).toBe(true);
          expect(enManaged?.builtIn).toBe(true);
          expect(enPublic).toEqual(enManaged);

          // 8-locale completeness for managers, all marked builtIn
          for (const loc of LOCALES) {
            const entry = allManaged.find((l) => l.code === loc);
            expect(entry).toBeDefined();
            expect(entry?.builtIn).toBe(true);
          }

          // Public list is exact enabled subsequence of managed list
          expect(publicOnly).toEqual(allManaged.filter((l) => l.enabled));

          // Order invariance under input row permutation
          const permuted = permuteWithKeys(rows, permKeys);
          expect(mergeLanguages(permuted, { includeDisabled: true })).toEqual(
            allManaged,
          );
          expect(mergeLanguages(permuted, { includeDisabled: false })).toEqual(
            publicOnly,
          );

          // Verify deterministic (sortOrder, code) order
          const orderByCode = new Map<string, number>();
          for (const row of rows) {
            orderByCode.set(row.code, row.sortOrder);
          }
          LOCALES.forEach((loc, idx) => {
            if (!orderByCode.has(loc)) {
              orderByCode.set(loc, 1000 + idx);
            }
          });
          for (let i = 1; i < allManaged.length; i++) {
            const prev = allManaged[i - 1]!;
            const curr = allManaged[i]!;
            const prevOrder = orderByCode.get(prev.code) ?? 0;
            const currOrder = orderByCode.get(curr.code) ?? 0;
            const cmp = prevOrder - currOrder || prev.code.localeCompare(curr.code);
            expect(cmp).toBeLessThanOrEqual(0);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("message-overrides-cache enforces defensive copy isolation, per-locale invalidation, 30s TTL expiry, and databaseScope bypass", () => {
    const rowArb: fc.Arbitrary<MessageOverrideRow> = fc.record({
      key: asciiPrintArb(1, 20),
      value: fc.string({ maxLength: 40 }),
    });
    const distinctLocalePairArb = fc
      .tuple(lowerAlphaArb(2, 5), lowerAlphaArb(2, 5))
      .filter(([a, b]) => a !== b);

    fc.assert(
      fc.property(
        distinctLocalePairArb,
        fc.array(rowArb, { minLength: 1, maxLength: 6 }),
        fc.array(rowArb, { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 0, max: 29_999 }),
        fc.integer({ min: 30_000, max: 120_000 }),
        ([locA, locB], rowsA, rowsB, beforeExpiryMs, afterExpiryMs) => {
          vi.useFakeTimers();
          const baseTime = new Date("2026-11-15T00:00:00.000Z");
          vi.setSystemTime(baseTime);
          setMessageOverridesCacheEnabledForTest(true);
          try {
            const expectedA = structuredClone(rowsA);
            const expectedB = structuredClone(rowsB);
            const mutableInput = rowsA.map((r) => ({ ...r }));

            setCachedMessageOverrides(locA, mutableInput);
            setCachedMessageOverrides(locB, rowsB);

            // Defensive copy isolation: mutating caller array/objects never mutates cached rows
            mutableInput[0]!.value = "MUTATED_VALUE";
            mutableInput.push({ key: "injected", value: "evil" });
            expect(getCachedMessageOverrides(locA)).toEqual(expectedA);

            // databaseScope transaction bypass: reads return null, writes do not populate outer cache
            const fakeTx = {} as unknown as TransactionDb;
            databaseScope.run(fakeTx, () => {
              expect(getCachedMessageOverrides(locA)).toBeNull();
              setCachedMessageOverrides(locA, [
                { key: "tx.only", value: "must-not-leak" },
              ]);
              setCachedMessageOverrides("tx-only-locale", [
                { key: "tx.only", value: "must-not-leak" },
              ]);
            });
            expect(getCachedMessageOverrides(locA)).toEqual(expectedA);
            expect(getCachedMessageOverrides("tx-only-locale")).toBeNull();

            // Per-locale invalidation clears only locA, leaves locB intact
            invalidateMessageOverridesCache(locA);
            expect(getCachedMessageOverrides(locA)).toBeNull();
            expect(getCachedMessageOverrides(locB)).toEqual(expectedB);

            // 30s TTL boundary: still valid before 30_000ms, expired at/after 30_000ms
            vi.setSystemTime(new Date(baseTime.getTime() + beforeExpiryMs));
            expect(getCachedMessageOverrides(locB)).toEqual(expectedB);

            vi.setSystemTime(new Date(baseTime.getTime() + afterExpiryMs));
            expect(getCachedMessageOverrides(locB)).toBeNull();
          } finally {
            invalidateMessageOverridesCache();
            setMessageOverridesCacheEnabledForTest(false);
            vi.useRealTimers();
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ===========================================================================
// 2. ICU message format contract & interface message validation
// ===========================================================================
describe("ICU message format contract & interface message validation (c55875a73 / #645)", () => {
  type IcuKind = "value" | "number" | "date" | "tag";
  type IcuSpec = { name: string; kind: IcuKind };

  const icuKindArb: fc.Arbitrary<IcuKind> = fc.constantFrom(
    "value",
    "number",
    "date",
    "tag",
  );

  function renderIcuFragment(
    spec: IcuSpec,
    variant: number,
    lit1: string,
    lit2: string,
  ): string {
    switch (spec.kind) {
      case "value":
        return variant % 2 === 0
          ? `{${spec.name}}`
          : `{${spec.name}, select, a {${lit1}} other {${lit2}}}`;
      case "number":
        return variant % 2 === 0
          ? `{${spec.name}, number}`
          : `{${spec.name}, plural, one {# ${lit1}} other {# ${lit2}}}`;
      case "date":
        return variant % 2 === 0
          ? `{${spec.name}, date, short}`
          : `{${spec.name}, time, short}`;
      case "tag":
        return `<${spec.name}>${lit1}</${spec.name}>`;
    }
  }

  const distinctSpecsArb = (
    minLength: number,
    maxLength: number,
  ): fc.Arbitrary<IcuSpec[]> =>
    fc
      .uniqueArray(lowerAlphaArb(2, 8), { minLength, maxLength })
      .chain((names) =>
        fc.tuple(
          ...names.map((name) =>
            icuKindArb.map((kind): IcuSpec => ({ name, kind })),
          ),
        ),
      );

  it("translationMessageCompatibility is reflexive and invariant under literal changes, fragment reordering, and compatible branch/style changes", () => {
    fc.assert(
      fc.property(
        distinctSpecsArb(0, 5),
        fc.array(fc.integer({ min: 0, max: 10 }), { minLength: 5, maxLength: 5 }),
        fc.array(fc.integer({ min: 0, max: 10 }), { minLength: 5, maxLength: 5 }),
        fc.array(fc.integer({ min: -100, max: 100 }), {
          minLength: 5,
          maxLength: 5,
        }),
        icuSafeLiteralArb,
        icuSafeLiteralArb,
        icuSafeLiteralArb,
        icuSafeLiteralArb,
        (specs, varA, varB, permKeys, l1, l2, l3, l4) => {
          const sourceParts = specs.map((spec, idx) =>
            renderIcuFragment(spec, varA[idx] ?? 0, l1, l2),
          );
          const source = `${l1} ${sourceParts.join(` ${l2} `)} ${l1}`;

          // Reflexivity
          expect(translationMessageCompatibility(source, source)).toEqual({
            compatible: true,
          });

          // Literal/order/branch invariance
          const targetParts = permuteWithKeys(
            specs.map((spec, idx) =>
              renderIcuFragment(spec, (varB[idx] ?? 0) + 1, l3, l4),
            ),
            permKeys,
          );
          const target = `${l4} ${targetParts.join(` ${l3} `)} ${l4}`;
          expect(translationMessageCompatibility(source, target)).toEqual({
            compatible: true,
          });
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces one-way numeric relaxation (number/plural -> plain value allowed, reverse rejected with changed)", () => {
    fc.assert(
      fc.property(
        lowerAlphaArb(2, 8),
        fc.boolean(),
        icuSafeLiteralArb,
        icuSafeLiteralArb,
        (name, usePlural, lit1, lit2) => {
          const numericForm = usePlural
            ? `{${name}, plural, one {# ${lit1}} other {# ${lit2}}}`
            : `{${name}, number}`;
          const plainForm = `${lit1} {${name}} ${lit2}`;

          expect(
            translationMessageCompatibility(numericForm, plainForm),
          ).toEqual({ compatible: true });

          expect(
            translationMessageCompatibility(plainForm, numericForm),
          ).toEqual({
            compatible: false,
            reason: "arguments",
            missing: [],
            unexpected: [],
            changed: [name],
          });
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("reports exact, pairwise-disjoint, sorted { missing, unexpected, changed } argument sets", () => {
    const incompatibleKindPairArb: fc.Arbitrary<[IcuKind, IcuKind]> =
      fc.constantFrom(
        ["value", "number"],
        ["value", "date"],
        ["value", "tag"],
        ["number", "date"],
        ["number", "tag"],
        ["date", "value"],
        ["date", "number"],
        ["date", "tag"],
        ["tag", "value"],
        ["tag", "number"],
        ["tag", "date"],
      );

    fc.assert(
      fc.property(
        fc.uniqueArray(lowerAlphaArb(2, 8), { minLength: 1, maxLength: 8 }),
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 8, maxLength: 8 }),
        incompatibleKindPairArb,
        icuSafeLiteralArb,
        (names, buckets, [srcKind, dstKind], lit) => {
          const keptSame: string[] = [];
          const keptChanged: string[] = [];
          const dropped: string[] = [];
          const added: string[] = [];

          names.forEach((name, idx) => {
            const bucket = buckets[idx] ?? 0;
            if (bucket === 0) keptSame.push(name);
            else if (bucket === 1) keptChanged.push(name);
            else if (bucket === 2) dropped.push(name);
            else added.push(name);
          });

          const srcFragments = [
            ...keptSame.map((name) => `{${name}}`),
            ...keptChanged.map((name) =>
              renderIcuFragment({ name, kind: srcKind }, 0, lit, lit),
            ),
            ...dropped.map((name) => `{${name}}`),
          ];
          const dstFragments = [
            ...keptSame.map((name) => `{${name}}`),
            ...keptChanged.map((name) =>
              renderIcuFragment({ name, kind: dstKind }, 0, lit, lit),
            ),
            ...added.map((name) => `{${name}}`),
          ];

          const result = translationMessageCompatibility(
            srcFragments.join(" "),
            dstFragments.join(" "),
          );

          if (
            dropped.length === 0 &&
            added.length === 0 &&
            keptChanged.length === 0
          ) {
            expect(result).toEqual({ compatible: true });
          } else {
            expect(result).toEqual({
              compatible: false,
              reason: "arguments",
              missing: [...dropped].sort(),
              unexpected: [...added].sort(),
              changed: [...keptChanged].sort(),
            });
            if (!result.compatible && result.reason === "arguments") {
              const all = [
                ...result.missing,
                ...result.unexpected,
                ...result.changed,
              ];
              expect(new Set(all).size).toBe(all.length);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("prioritizes source-syntax over target syntax errors", () => {
    const invalidIcuArb = fc.constantFrom(
      "{unclosed",
      "{count, plural, one {missing other}}",
      "<tag>unclosed",
      "{bad, unknownType}",
      "{count, plural, one {a}",
    );

    fc.assert(
      fc.property(
        invalidIcuArb,
        fc.oneof(invalidIcuArb, icuSafeLiteralArb),
        (badSource, anyTarget) => {
          expect(translationMessageCompatibility(badSource, anyTarget)).toEqual(
            { compatible: false, reason: "source-syntax" },
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(icuSafeLiteralArb, invalidIcuArb, (goodSource, badTarget) => {
        expect(translationMessageCompatibility(goodSource, badTarget)).toEqual({
          compatible: false,
          reason: "syntax",
        });
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("interfaceMessageBases falls back unknown locales to English and validateInterfaceMessage enforces key/blank/base/ICU rules", () => {
    const { english } = interfaceMessageBases(DEFAULT_LOCALE);
    const sampleKeys = [
      "common.save",
      "sessionPlanning.respondBy",
      "public.signup.agree",
      "workflows.qualificationCount",
    ].filter((k) => k in english);
    expect(sampleKeys.length).toBeGreaterThan(0);

    fc.assert(
      fc.property(
        fc
          .oneof(asciiPrintArb(2, 10), prototypeKeyArb, fc.constant(""))
          .filter((loc) => !(LOCALES as readonly string[]).includes(loc)),
        (unknownLocale) => {
          const bases = interfaceMessageBases(unknownLocale);
          expect(bases.local).toEqual(english);
          expect(bases.english).toEqual(english);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        localeArb,
        asciiPrintArb(3, 24).map((s) => `unknown_section.${s}`),
        fc.string({ maxLength: 30 }),
        (locale, unknownKey, value) => {
          expect(unknownKey in english).toBe(false);
          let caught: unknown;
          try {
            validateInterfaceMessage(locale, unknownKey, value);
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(TRPCError);
          expect((caught as TRPCError).code).toBe("BAD_REQUEST");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        localeArb,
        fc.constantFrom(...sampleKeys),
        fc.string({ unit: fc.constantFrom(" ", "\t", "\n"), maxLength: 6 }),
        (locale, key, blankValue) => {
          const { local } = interfaceMessageBases(locale);
          const expectedBase = local[key] ?? english[key]!;
          // Blank reset is always accepted
          expect(validateInterfaceMessage(locale, key, blankValue)).toEqual({
            base: expectedBase,
          });
          // Exact base reset is always accepted
          expect(validateInterfaceMessage(locale, key, expectedBase)).toEqual({
            base: expectedBase,
          });
          // Malformed ICU syntax is rejected with BAD_REQUEST
          expect(() =>
            validateInterfaceMessage(locale, key, "{unclosed"),
          ).toThrow(TRPCError);
          // Unexpected placeholder is rejected with BAD_REQUEST
          expect(() =>
            validateInterfaceMessage(
              locale,
              key,
              `${expectedBase} {unexpectedArgXyz}`,
            ),
          ).toThrow(TRPCError);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ===========================================================================
// 3. Translation access, intent schemas, hashing, stateful client machine &
//    destination/review helpers
// ===========================================================================
describe("translation access, intent schemas, hashing, stateful client & review helpers (bba574d26, 4945d0d8e, 80177f697, 865a9096b, 3527c82f7 / #804, c55875a73 / #654/#656/#667)", () => {
  it("translationAccess enforces VIEWER isolation, management != edit, publish/request mutual exclusion, and enter equivalence", () => {
    const accountArb = fc.option(
      fc.record({
        role: fc.option(fc.oneof(roleArb, fc.string({ maxLength: 16 })), {
          nil: null,
        }),
        canTranslate: fc.option(fc.boolean(), { nil: null }),
      }),
      { nil: null },
    );

    fc.assert(
      fc.property(accountArb, (account) => {
        const res = translationAccess(account);
        if (account?.role === "VIEWER") {
          expect(res).toEqual({
            edit: false,
            publish: false,
            request: false,
            enter: false,
          });
        }
        if (account?.canTranslate !== true) {
          expect(res.edit).toBe(false);
        }
        expect(res.publish && res.request).toBe(false);
        expect(res.enter).toBe(res.edit || res.publish || res.request);
        expect(res.publish).toBe(
          account?.role === "ADMIN" || account?.role === "HEAD",
        );
        expect(res.request).toBe(account?.role === "COORDINATOR");
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("translationIntentEnvelope and translationIntentReference lowercase UUIDs and pin version === 1", () => {
    fc.assert(
      fc.property(
        uuidV4Arb,
        fc.array(fc.boolean(), { minLength: 36, maxLength: 36 }),
        safeIdArb(1, 20),
        modeArb,
        fc.integer({ min: -5, max: 10 }).filter((v) => v !== 1),
        (uuid, caseBits, actorId, mode, badVersion) => {
          const mixedUuid = randomizeCase(uuid, caseBits);

          const env = translationIntentEnvelope.parse({
            version: 1,
            id: mixedUuid,
            actorId,
            mode,
          });
          expect(env.version).toBe(1);
          expect(env.id).toBe(uuid.toLowerCase());
          expect(env.actorId).toBe(actorId);
          expect(env.mode).toBe(mode);

          const ref = translationIntentReference.parse({
            actorId,
            intentId: mixedUuid,
          });
          expect(ref.intentId).toBe(uuid.toLowerCase());

          expect(
            translationIntentEnvelope.safeParse({
              version: badVersion,
              id: mixedUuid,
              actorId,
              mode,
            }).success,
          ).toBe(false);
          expect(
            translationIntentEnvelope.safeParse({
              version: 1,
              id: "not-a-uuid",
              actorId,
              mode,
            }).success,
          ).toBe(false);
          expect(
            translationIntentReference.safeParse({
              actorId: "",
              intentId: mixedUuid,
            }).success,
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("translationIntentInputHash is invariant to key order and extra fields, and domain-separated across (operation, mode, business)", () => {
    const businessForOp = (
      op: TranslationOperation,
    ): fc.Arbitrary<Record<string, unknown>> => {
      switch (op) {
        case "localization.setString":
        case "home.setContent":
          return fc.record({
            locale: localeArb,
            key: asciiPrintArb(1, 24),
            value: fc.string({ maxLength: 60 }),
          });
        case "home.setNewsTranslation":
          return fc.record({
            postId: safeIdArb(1, 20),
            locale: localeArb,
            title: nonBlankTextArb(1, 40),
            body: fc.string({ maxLength: 60 }),
          });
        case "home.setSectionTranslation":
          return fc.record({
            sectionId: safeIdArb(1, 20),
            locale: localeArb,
            title: nonBlankTextArb(1, 40),
            body: fc.string({ maxLength: 60 }),
          });
        case "home.setPageTitle":
          return fc.record({
            id: safeIdArb(1, 20),
            locale: localeArb,
            value: fc.string({ maxLength: 60 }),
          });
      }
    };

    const opPayloadArb = operationArb.chain((op) =>
      businessForOp(op).map((business) => ({ op, business })),
    );

    fc.assert(
      fc.property(
        opPayloadArb,
        modeArb,
        safeIdArb(4, 16),
        fc.string({ maxLength: 30 }),
        ({ op, business }, mode, extraVal, extraBaseline) => {
          const baseHash = translationIntentInputHash(op, mode, business);
          expect(baseHash).toMatch(/^[a-f0-9]{64}$/);

          // Key-order invariance
          const reversed = reverseObjectKeys(business) as Record<
            string,
            unknown
          >;
          expect(translationIntentInputHash(op, mode, reversed)).toBe(baseHash);

          // Extra-field stripping invariance (envelope, baseline, mutable role)
          const withExtras: Record<string, unknown> = {
            ...business,
            [TRANSLATION_BASELINE]: {
              version: 1,
              fingerprint: extraBaseline,
            },
            role: "ADMIN",
            sessionVersion: 99,
            extraIgnored: extraVal,
          };
          expect(translationIntentInputHash(op, mode, withExtras)).toBe(
            baseHash,
          );

          // Domain separation across mode
          const otherMode: TranslationIntentMode =
            mode === "DRAFT" ? "PUBLISH" : "DRAFT";
          expect(translationIntentInputHash(op, otherMode, business)).not.toBe(
            baseHash,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Domain separation across operations sharing identical payload shape
    fc.assert(
      fc.property(
        localeArb,
        asciiPrintArb(1, 20),
        fc.string({ maxLength: 40 }),
        modeArb,
        (locale, key, value, mode) => {
          const payload = { locale, key, value };
          const h1 = translationIntentInputHash(
            "localization.setString",
            mode,
            payload,
          );
          const h2 = translationIntentInputHash(
            "home.setContent",
            mode,
            payload,
          );
          expect(h1).not.toBe(h2);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("createTranslationIntentClient stateful model: strict 4-field persistence, per-actor fence, terminal monotonicity, dismissal refusal, and reload", () => {
    const FIXED_RECEIPT_DATE = new Date("2026-11-15T12:00:00.000Z");
    const ACTOR_POOL = ["actor-a", "actor-b", "actor-c"] as const;
    const UUID_POOL = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
      "44444444-4444-4444-8444-444444444444",
      "55555555-5555-4555-8555-555555555555",
      "66666666-6666-4666-8666-666666666666",
    ] as const;

    const refKey = (m: TranslationIntentMetadata) => `${m.actorId}\0${m.id}`;

    type TerminalReceipt = Exclude<
      TranslationReceiptResult,
      { status: "NOT_RECORDED" }
    >;

    type ModelEntry = {
      metadata: TranslationIntentMetadata;
      status: "PENDING" | "UNKNOWN" | "ACCEPTED" | "STOPPED";
      absent: boolean;
      receipt?: TerminalReceipt;
    };

    type IntentModel = {
      entries: Map<string, ModelEntry>;
      terminals: Map<string, TerminalReceipt>;
      known: TranslationIntentMetadata[];
    };

    type IntentReal = {
      storage: ReturnType<typeof createMemoryStorage>;
      client: TranslationIntentClient;
    };

    function makeReceipt(
      metadata: TranslationIntentMetadata,
      outcomeKind: "ACCEPTED" | "STOPPED" | "NOT_RECORDED",
    ): TranslationReceiptResult {
      if (outcomeKind === "NOT_RECORDED") {
        return { status: "NOT_RECORDED", version: 1, intentId: metadata.id };
      }
      if (outcomeKind === "STOPPED") {
        return {
          status: "STOPPED",
          version: 1,
          intentId: metadata.id,
          stoppedAt: FIXED_RECEIPT_DATE,
        };
      }
      const clearable =
        metadata.operation === "localization.setString" ||
        metadata.operation === "home.setContent";
      return {
        status: "ACCEPTED",
        version: 1,
        intentId: metadata.id,
        operation: metadata.operation,
        mode: metadata.mode,
        outcome: metadata.mode === "DRAFT" ? "DRAFT_SUBMITTED" : "PUBLISHED",
        acceptedAt: FIXED_RECEIPT_DATE,
        draftId:
          metadata.mode === "DRAFT"
            ? `draft-${metadata.id.slice(0, 8)}`
            : null,
        cleared: clearable ? false : null,
        replayed: false,
      };
    }

    function assertStorageMetadataStrict(
      storage: ReturnType<typeof createMemoryStorage>,
      expected: Map<string, ModelEntry>,
    ) {
      const raw = storage.getItem(TRANSLATION_INTENT_STORAGE_KEY);
      if (raw === null) {
        expect(expected.size).toBe(0);
        return;
      }
      const parsed = JSON.parse(raw) as unknown;
      expect(Array.isArray(parsed)).toBe(true);
      const list = parsed as Record<string, unknown>[];
      expect(list).toHaveLength(expected.size);
      const keysInStorage = new Set<string>();
      for (const rec of list) {
        expect(Object.keys(rec).sort()).toEqual([
          "actorId",
          "id",
          "mode",
          "operation",
        ]);
        const k = `${String(rec.actorId)}\0${String(rec.id)}`;
        keysInStorage.add(k);
        expect(rec).toEqual(expected.get(k)?.metadata);
      }
      expect(keysInStorage.size).toBe(expected.size);
    }

    class AdmitCommand implements fc.Command<IntentModel, IntentReal> {
      constructor(private readonly candidate: TranslationIntentMetadata) {}
      check(): boolean {
        return true;
      }
      run(m: IntentModel, r: IntentReal): void {
        const key = refKey(this.candidate);
        const actorHasUnresolved = [...m.entries.values()].some(
          (entry) =>
            entry.metadata.actorId === this.candidate.actorId &&
            (entry.status === "PENDING" || entry.status === "UNKNOWN"),
        );
        const duplicateIdentity = m.entries.has(key) || m.terminals.has(key);

        if (actorHasUnresolved || duplicateIdentity) {
          expect(() => r.client.admit(this.candidate)).toThrow();
        } else {
          const admitted = r.client.admit(this.candidate);
          m.entries.set(key, {
            metadata: admitted,
            status: "PENDING",
            absent: false,
          });
          m.known.push(admitted);
        }

        const snap = r.client.getSnapshot();
        expect(snap.ready).toBe(true);
        expect(snap.storageError).toBe(false);
        expect(snap.entries).toHaveLength(m.entries.size);
        assertStorageMetadataStrict(r.storage, m.entries);
      }
      toString(): string {
        return `admit(${this.candidate.actorId},${this.candidate.id.slice(0, 4)},${this.candidate.mode})`;
      }
    }

    class ResolveCommand implements fc.Command<IntentModel, IntentReal> {
      constructor(
        private readonly idx: number,
        private readonly kind: "ACCEPTED" | "STOPPED" | "NOT_RECORDED",
      ) {}
      check(m: Readonly<IntentModel>): boolean {
        return m.known.length > 0;
      }
      run(m: IntentModel, r: IntentReal): void {
        const metadata = m.known[this.idx % m.known.length]!;
        const key = refKey(metadata);
        const receipt = makeReceipt(metadata, this.kind);
        const priorTerminal = m.terminals.get(key);

        if (priorTerminal) {
          // Terminal monotonicity: never regresses from ACCEPTED/STOPPED
          const actual = r.client.resolve(metadata, receipt);
          expect(actual).toEqual(priorTerminal);
          const snapEntry = r.client
            .getSnapshot()
            .entries.find((e) => refKey(e.metadata) === key);
          if (m.entries.has(key)) {
            expect(snapEntry?.status).toBe(priorTerminal.status);
            expect(snapEntry?.absent).toBe(false);
          } else {
            expect(snapEntry).toBeUndefined();
          }
          return;
        }

        const modelEntry = m.entries.get(key);
        if (!modelEntry) {
          expect(() => r.client.resolve(metadata, receipt)).toThrow();
          return;
        }

        const actual = r.client.resolve(metadata, receipt);
        expect(actual).toEqual(receipt);
        if (receipt.status === "NOT_RECORDED") {
          m.entries.set(key, {
            metadata: modelEntry.metadata,
            status: "UNKNOWN",
            absent: true,
          });
        } else {
          m.terminals.set(key, receipt);
          m.entries.set(key, {
            metadata: modelEntry.metadata,
            status: receipt.status,
            absent: false,
            receipt,
          });
        }

        const snapEntry = r.client
          .getSnapshot()
          .entries.find((e) => refKey(e.metadata) === key);
        expect(snapEntry).toBeDefined();
        const updated = m.entries.get(key)!;
        expect(snapEntry?.status).toBe(updated.status);
        expect(snapEntry?.absent).toBe(updated.absent);
        if (updated.receipt) {
          expect(snapEntry?.receipt).toEqual(updated.receipt);
          expect(isTranslationIntentUnresolved(snapEntry!)).toBe(false);
        } else {
          expect(isTranslationIntentUnresolved(snapEntry!)).toBe(true);
        }
      }
      toString(): string {
        return `resolve(#${this.idx},${this.kind})`;
      }
    }

    class DismissCommand implements fc.Command<IntentModel, IntentReal> {
      constructor(private readonly idx: number) {}
      check(m: Readonly<IntentModel>): boolean {
        return m.known.length > 0;
      }
      run(m: IntentModel, r: IntentReal): void {
        const metadata = m.known[this.idx % m.known.length]!;
        const key = refKey(metadata);
        const modelEntry = m.entries.get(key);

        if (
          !modelEntry ||
          modelEntry.status === "PENDING" ||
          modelEntry.status === "UNKNOWN"
        ) {
          // Refuses dismissal while unresolved or absent
          expect(() => r.client.dismiss(metadata)).toThrow();
        } else {
          r.client.dismiss(metadata);
          m.entries.delete(key);
        }

        expect(r.client.getSnapshot().entries).toHaveLength(m.entries.size);
        assertStorageMetadataStrict(r.storage, m.entries);
      }
      toString(): string {
        return `dismiss(#${this.idx})`;
      }
    }

    class ReloadCommand implements fc.Command<IntentModel, IntentReal> {
      check(): boolean {
        return true;
      }
      run(m: IntentModel, r: IntentReal): void {
        r.client = createTranslationIntentClient(() => r.storage);
        r.client.hydrate();
        m.terminals.clear();
        for (const [key, entry] of m.entries) {
          m.entries.set(key, {
            metadata: entry.metadata,
            status: "UNKNOWN",
            absent: false,
          });
        }
        const snap = r.client.getSnapshot();
        expect(snap.ready).toBe(true);
        expect(snap.storageError).toBe(false);
        expect(snap.entries).toHaveLength(m.entries.size);
        for (const entry of snap.entries) {
          expect(entry.status).toBe("UNKNOWN");
          expect(entry.absent).toBe(false);
          expect(entry.canRetry).toBe(false);
          expect(entry.canRefresh).toBe(false);
        }
        assertStorageMetadataStrict(r.storage, m.entries);
      }
      toString(): string {
        return "reload()";
      }
    }

    const admitCmdArb = fc
      .record({
        id: fc.constantFrom(...UUID_POOL),
        actorId: fc.constantFrom(...ACTOR_POOL),
        operation: operationArb,
        mode: modeArb,
      })
      .map((meta) => new AdmitCommand(meta));

    const resolveCmdArb = fc
      .tuple(
        fc.integer({ min: 0, max: 20 }),
        fc.constantFrom(
          "ACCEPTED" as const,
          "STOPPED" as const,
          "NOT_RECORDED" as const,
        ),
      )
      .map(([idx, kind]) => new ResolveCommand(idx, kind));

    const dismissCmdArb = fc
      .integer({ min: 0, max: 20 })
      .map((idx) => new DismissCommand(idx));

    const reloadCmdArb = fc.constant(new ReloadCommand());

    fc.assert(
      fc.property(
        fc.commands(
          [admitCmdArb, resolveCmdArb, dismissCmdArb, reloadCmdArb],
          { maxCommands: 20 },
        ),
        (cmds) => {
          fc.modelRun(() => {
            const storage = createMemoryStorage();
            return {
              model: {
                entries: new Map<string, ModelEntry>(),
                terminals: new Map<string, TerminalReceipt>(),
                known: [],
              },
              real: {
                storage,
                client: createTranslationIntentClient(() => storage),
              },
            };
          }, cmds);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("createTranslationIntentClient fails closed on corrupted storage without clobbering raw storage", () => {
    const validMeta: TranslationIntentMetadata = {
      id: "123e4567-e89b-42d3-a456-426614174000",
      actorId: "actor-1",
      operation: "localization.setString",
      mode: "DRAFT",
    };
    const corruptedRawArb = fc.oneof(
      fc.constant("{not-json"),
      fc.constant("null"),
      fc.constant("{}"),
      fc.constant(JSON.stringify([validMeta, validMeta])),
      asciiPrintArb(1, 16).map((extra) =>
        JSON.stringify([{ ...validMeta, body: extra }]),
      ),
      fc.constant(JSON.stringify([{ ...validMeta, id: "not-a-uuid" }])),
    );

    fc.assert(
      fc.property(corruptedRawArb, (raw) => {
        const storage = createMemoryStorage();
        storage.setItem(TRANSLATION_INTENT_STORAGE_KEY, raw);
        const client = createTranslationIntentClient(() => storage);
        client.hydrate();
        expect(client.getSnapshot().storageError).toBe(true);
        expect(() => client.admit(validMeta)).toThrow();
        expect(storage.getItem(TRANSLATION_INTENT_STORAGE_KEY)).toBe(raw);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("parseTranslationIntentReceipt enforces DRAFT/draftId and clearable/cleared cross-field invariants", () => {
    const metaArb: fc.Arbitrary<TranslationIntentMetadata> = fc.record({
      id: uuidV4Arb,
      actorId: safeIdArb(1, 16),
      operation: operationArb,
      mode: modeArb,
    });

    fc.assert(
      fc.property(
        metaArb,
        safeIdArb(2, 16),
        fc.boolean(),
        boundedDateArb,
        (metadata, draftIdVal, replayed, timestamp) => {
          const clearable =
            metadata.operation === "localization.setString" ||
            metadata.operation === "home.setContent";
          const outcome =
            metadata.mode === "DRAFT" ? "DRAFT_SUBMITTED" : "PUBLISHED";

          // Valid NOT_RECORDED & STOPPED
          expect(
            parseTranslationIntentReceipt(metadata, {
              status: "NOT_RECORDED",
              version: 1,
              intentId: metadata.id,
            }),
          ).toEqual({
            status: "NOT_RECORDED",
            version: 1,
            intentId: metadata.id,
          });
          expect(
            parseTranslationIntentReceipt(metadata, {
              status: "STOPPED",
              version: 1,
              intentId: metadata.id,
              stoppedAt: timestamp,
            }),
          ).toEqual({
            status: "STOPPED",
            version: 1,
            intentId: metadata.id,
            stoppedAt: timestamp,
          });

          // Valid ACCEPTED
          const validAccepted = {
            status: "ACCEPTED" as const,
            version: 1 as const,
            intentId: metadata.id,
            operation: metadata.operation,
            mode: metadata.mode,
            outcome,
            acceptedAt: timestamp,
            draftId: metadata.mode === "DRAFT" ? draftIdVal : null,
            cleared: clearable ? false : null,
            replayed,
          };
          expect(
            parseTranslationIntentReceipt(metadata, validAccepted),
          ).toEqual(validAccepted);

          // Violate DRAFT <=> draftId !== null
          expect(() =>
            parseTranslationIntentReceipt(metadata, {
              ...validAccepted,
              draftId: metadata.mode === "DRAFT" ? null : draftIdVal,
            }),
          ).toThrow();

          // Violate clearable vs non-clearable cleared rules
          if (clearable) {
            expect(() =>
              parseTranslationIntentReceipt(metadata, {
                ...validAccepted,
                cleared: null,
              }),
            ).toThrow();
            if (metadata.mode === "DRAFT") {
              expect(() =>
                parseTranslationIntentReceipt(metadata, {
                  ...validAccepted,
                  cleared: true,
                }),
              ).toThrow();
            } else {
              expect(
                parseTranslationIntentReceipt(metadata, {
                  ...validAccepted,
                  cleared: true,
                }),
              ).toMatchObject({ status: "ACCEPTED", cleared: true });
            }
          } else {
            expect(() =>
              parseTranslationIntentReceipt(metadata, {
                ...validAccepted,
                cleared: false,
              }),
            ).toThrow();
            expect(() =>
              parseTranslationIntentReceipt(metadata, {
                ...validAccepted,
                cleared: true,
              }),
            ).toThrow();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("visibleTranslationPayload strips _destinationBaseline and sets needsResubmission iff baseline is missing or invalid", () => {
    const visibleFieldsArb = fc.dictionary(
      asciiPrintArb(1, 12).filter(
        (k) => k !== TRANSLATION_BASELINE && k !== "__proto__",
      ),
      fc.oneof(fc.string({ maxLength: 30 }), fc.integer(), fc.boolean()),
      { maxKeys: 6, noNullPrototype: true },
    );
    const badBaselineArb = fc.oneof(
      fc.constant(undefined),
      fc.constant(null),
      fc.constant({ version: 2, fingerprint: "a".repeat(64) }),
      fc.constant({ version: 1, fingerprint: "A".repeat(64) }),
      hexStringArb(63).map((fp) => ({ version: 1, fingerprint: fp })),
      hexStringArb(65).map((fp) => ({ version: 1, fingerprint: fp })),
      fc.string({ maxLength: 20 }),
    );

    fc.assert(
      fc.property(
        visibleFieldsArb,
        hexStringArb(64),
        badBaselineArb,
        (visibleFields, validFp, badBaseline) => {
          const validRes = visibleTranslationPayload({
            ...visibleFields,
            [TRANSLATION_BASELINE]: { version: 1, fingerprint: validFp },
          });
          expect(TRANSLATION_BASELINE in validRes.payload).toBe(false);
          expect(validRes.payload).toEqual(visibleFields);
          expect(validRes.needsResubmission).toBe(false);

          const badInput: Record<string, unknown> = { ...visibleFields };
          if (badBaseline !== undefined) {
            badInput[TRANSLATION_BASELINE] = badBaseline;
          }
          const badRes = visibleTranslationPayload(badInput);
          expect(TRANSLATION_BASELINE in badRes.payload).toBe(false);
          expect(badRes.payload).toEqual(visibleFields);
          expect(badRes.needsResubmission).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("parseTranslationReviewDecision, captureTranslationReviewAuthority, isTranslationPublication, and pageTitleReference uphold scoping and fallback invariants", () => {
    // parseTranslationReviewDecision
    fc.assert(
      fc.property(
        safeIdArb(1, 20),
        fc.boolean(),
        boundedDateArb,
        fc.boolean(),
        (id, approve, date, asIso) => {
          const parsed = parseTranslationReviewDecision({
            id,
            approve,
            expectedUpdatedAt: asIso ? date.toISOString() : date,
          });
          expect(parsed.id).toBe(id);
          expect(parsed.approve).toBe(approve);
          expect(parsed.expectedUpdatedAt).toBeInstanceOf(Date);
          expect(parsed.expectedUpdatedAt.getTime()).toBe(date.getTime());

          expect(() =>
            parseTranslationReviewDecision({
              id,
              approve: "yes",
              expectedUpdatedAt: date,
            }),
          ).toThrow(TRPCError);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // captureTranslationReviewAuthority snapshots generations by value
    fc.assert(
      fc.property(
        safeIdArb(1, 20),
        roleArb,
        fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
        fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
        (id, role, sessionVersion, historyAccessRevision) => {
          const session: Session = {
            expires: "2099-01-01T00:00:00.000Z",
            user: { id, name: "Test", email: null, image: null },
            role,
            tutorId: null,
            sessionVersion,
            historyAccessRevision,
          };
          const captured = captureTranslationReviewAuthority(session);
          session.sessionVersion = 9999;
          session.historyAccessRevision = 9999;
          session.user.id = "mutated-id";
          expect(captured).toEqual({
            actorId: id,
            sessionVersion,
            historyAccessRevision,
          });
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // isTranslationPublication AsyncLocalStorage scoping
    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        safeIdArb(1, 16),
        roleArb,
        operationArb,
        operationArb,
        (reviewerId, callerId, role, scopedOp, checkOp) => {
          // Outside scope: always false
          expect(isTranslationPublication(reviewerId, "HEAD", scopedOp)).toBe(
            false,
          );
          expect(isTranslationPublication(reviewerId, "ADMIN", scopedOp)).toBe(
            false,
          );

          const leaf = scopedOp.split(".").at(-1)!;
          translationPublicationScope.run(
            { reviewerId, operation: scopedOp },
            () => {
              const expectedFull =
                callerId === reviewerId &&
                (role === "HEAD" || role === "ADMIN") &&
                (scopedOp === checkOp || leaf === checkOp);
              expect(isTranslationPublication(callerId, role, checkOp)).toBe(
                expectedFull,
              );
              const expectedLeaf =
                callerId === reviewerId &&
                (role === "HEAD" || role === "ADMIN");
              expect(isTranslationPublication(callerId, role, leaf)).toBe(
                expectedLeaf,
              );
            },
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // pageTitleReference strict [locale, "en"] fallback without third-locale substitution
    const nonEnLocaleArb = fc.constantFrom("zh", "es", "ja", "ko", "el", "de", "fr");
    fc.assert(
      fc.property(
        nonEnLocaleArb,
        nonEnLocaleArb,
        fc.option(nonBlankTextArb(1, 20), { nil: undefined }),
        fc.option(nonBlankTextArb(1, 20), { nil: undefined }),
        nonBlankTextArb(1, 20),
        (requestedLocale, thirdLocale, reqTitle, enTitle, thirdTitle) => {
          fc.pre(requestedLocale !== thirdLocale);
          const titles: Record<string, string> = {
            [thirdLocale]: thirdTitle,
          };
          if (reqTitle !== undefined) titles[requestedLocale] = reqTitle;
          if (enTitle !== undefined) titles.en = enTitle;

          const resolved = pageTitleReference(titles, requestedLocale);
          if (reqTitle !== undefined) {
            expect(resolved).toEqual({
              value: reqTitle,
              locale: requestedLocale,
            });
          } else if (enTitle !== undefined) {
            expect(resolved).toEqual({ value: enTitle, locale: "en" });
          } else {
            // Never substitutes thirdLocale!
            expect(resolved).toBeNull();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Non-object / array / blank inputs return null
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.string(),
          fc.integer(),
          fc.array(fc.string()),
          fc.constant({ en: "   ", zh: "\t\n" }),
        ),
        localeArb,
        (badTitle, loc) => {
          expect(pageTitleReference(badTitle, loc)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ===========================================================================
// 4. CMS page blocks, home content/slugs/defaults/images & landing links
// ===========================================================================
describe("CMS page blocks, home content/slugs/defaults/images & landing links (7761f9728, 1961110e7, 2ccf57d87, 6ff12f768, 6de9e2a9d)", () => {
  it("isSafeBlockHref rejects dangerous schemes, protocol-relative paths, control chars, whitespace, and >2000 chars while accepting safe hrefs", () => {
    const safeRootPathArb = fc
      .array(slugSegmentArb(1, 10), { minLength: 1, maxLength: 4 })
      .map((segs) => `/${segs.join("/")}`);
    const safeUrlArb = fc.oneof(
      safeRootPathArb,
      slugSegmentArb(2, 10).map((host) => `https://${host}.example.org/docs`),
      slugSegmentArb(2, 10).map((host) => `http://${host}.example.org/page`),
      slugSegmentArb(2, 10).map((user) => `mailto:${user}@example.org`),
    );

    fc.assert(
      fc.property(safeUrlArb, (href) => {
        expect(isSafeBlockHref(href)).toBe(true);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const dangerousSchemeArb = fc.constantFrom(
      "javascript:",
      "JavaScript:",
      "data:",
      "DATA:",
      "vbscript:",
      "file:",
    );
    const unsafeHrefArb = fc.oneof(
      fc.constant(""),
      fc.constant("   "),
      fc
        .tuple(dangerousSchemeArb, asciiPrintArb(1, 20))
        .map(([scheme, rest]) => `${scheme}${rest}`),
      asciiPrintArb(1, 20).map((rest) => `//${rest}`),
      asciiPrintArb(1, 20).map((rest) => `/\\${rest}`),
      safeRootPathArb.map((p) => ` ${p}`),
      safeRootPathArb.map((p) => `${p} `),
      fc
        .tuple(safeRootPathArb, fc.integer({ min: 0, max: 31 }))
        .map(([p, code]) => `${p}${String.fromCharCode(code)}`),
      safeRootPathArb.map((p) => `${p}\u007f`),
      fc.constant(`/${"a".repeat(2000)}`),
    );

    fc.assert(
      fc.property(unsafeHrefArb, (href) => {
        expect(isSafeBlockHref(href)).toBe(false);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isSafeImageId matches strict /^[a-zA-Z0-9_-]{1,64}$/", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          safeIdArb(1, 64),
          safeIdArb(65, 80),
          fc.string({ maxLength: 30 }),
          fc.constant("../escape"),
          fc.constant("a/b"),
          fc.constant(""),
        ),
        (id) => {
          expect(isSafeImageId(id)).toBe(/^[a-zA-Z0-9_-]{1,64}$/.test(id));
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("layoutSchema validates DEFAULT_LAYOUT, round-trips valid JSON layouts, and rejects nested COLUMNS, >100 blocks, >4 columns, and unsafe hrefs", () => {
    expect(layoutSchema.parse(DEFAULT_LAYOUT)).toEqual(DEFAULT_LAYOUT);

    const localizedMapArb = fc.dictionary(
      localeArb,
      fc.string({ maxLength: 40 }),
      { minKeys: 1, maxKeys: 3, noNullPrototype: true },
    );

    const leafBlockArb: fc.Arbitrary<LeafBlock> = fc.oneof(
      fc
        .tuple(
          safeIdArb(1, 12),
          localizedMapArb,
          fc.option(fc.constantFrom("left" as const, "center" as const), {
            nil: undefined,
          }),
        )
        .map(([id, text, align]) => ({
          id,
          type: "RICH_TEXT" as const,
          ...(align ? { align } : {}),
          text,
        })),
      fc
        .tuple(
          safeIdArb(1, 12),
          fc.oneof(fc.constant(""), safeIdArb(1, 20)),
          fc.option(
            fc.constantFrom(
              "narrow" as const,
              "wide" as const,
              "full" as const,
            ),
            { nil: undefined },
          ),
        )
        .map(([id, imageId, width]) => ({
          id,
          type: "IMAGE" as const,
          imageId,
          ...(width ? { width } : {}),
        })),
      fc
        .tuple(
          safeIdArb(1, 12),
          fc.array(
            fc.record({
              label: localizedMapArb,
              href: fc.constantFrom("", "/about", "https://example.org"),
              style: fc.constantFrom(
                "primary" as const,
                "secondary" as const,
              ),
            }),
            { maxLength: 3 },
          ),
        )
        .map(([id, buttons]) => ({
          id,
          type: "BUTTONS" as const,
          buttons,
        })),
    );

    const blockArb: fc.Arbitrary<Block> = fc.oneof(
      fc
        .tuple(
          safeIdArb(1, 12),
          fc.constantFrom(
            "HERO" as const,
            "FEATURES" as const,
            "SECTIONS" as const,
            "NEWS" as const,
          ),
        )
        .map(([id, type]) => ({ id, type })),
      leafBlockArb,
      fc
        .tuple(
          safeIdArb(1, 12),
          fc.boolean(),
          fc.array(fc.array(leafBlockArb, { maxLength: 2 }), {
            minLength: 1,
            maxLength: 4,
          }),
        )
        .map(([id, card, columns]) => ({
          id,
          type: "COLUMNS" as const,
          card,
          columns,
        })),
    );

    fc.assert(
      fc.property(fc.array(blockArb, { maxLength: 8 }), (layout) => {
        const parsed = layoutSchema.parse(layout);
        const roundTripped = layoutSchema.parse(
          JSON.parse(JSON.stringify(parsed)) as unknown,
        );
        expect(roundTripped).toEqual(parsed);
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // Reject nested COLUMNS
    expect(
      layoutSchema.safeParse([
        {
          id: "outer",
          type: "COLUMNS",
          columns: [
            [{ id: "inner", type: "COLUMNS", columns: [[]] }],
          ],
        },
      ]).success,
    ).toBe(false);

    // Reject >100 blocks
    const tooMany = Array.from({ length: 101 }, (_, i) => ({
      id: `b${i}`,
      type: "HERO" as const,
    }));
    expect(layoutSchema.safeParse(tooMany).success).toBe(false);

    // Reject >4 columns
    expect(
      layoutSchema.safeParse([
        {
          id: "cols5",
          type: "COLUMNS",
          columns: [[], [], [], [], []],
        },
      ]).success,
    ).toBe(false);

    // Reject unsafe button href
    expect(
      layoutSchema.safeParse([
        {
          id: "btns",
          type: "BUTTONS",
          buttons: [
            {
              label: { en: "Bad" },
              href: "javascript:alert(1)",
              style: "primary",
            },
          ],
        },
      ]).success,
    ).toBe(false);
  });

  it("resolveLocalized and pickLocalized enforce exact [locale, 'en', first] precedence including empty string and prototype-key safety", () => {
    const mapArb = fc.dictionary(
      fc.constantFrom("en", "zh", "es", "fr", "de"),
      fc.oneof(fc.constant(""), fc.string({ maxLength: 20 })),
      { maxKeys: 5, noNullPrototype: true },
    );

    fc.assert(
      fc.property(
        fc.option(mapArb, { nil: undefined }),
        fc.oneof(
          fc.constantFrom("en", "zh", "es", "fr", "de", "ja"),
          prototypeKeyArb,
        ),
        (map, locale) => {
          const resolved = resolveLocalized(map, locale);
          expect(pickLocalized(map, locale)).toBe(resolved.value);
          expect(typeof resolved.value).toBe("string");

          if (!map) {
            expect(resolved).toEqual({ value: "", locale: undefined });
            return;
          }
          if (Object.hasOwn(map, locale)) {
            expect(resolved).toEqual({ value: map[locale], locale });
          } else if (Object.hasOwn(map, "en")) {
            expect(resolved).toEqual({ value: map.en, locale: "en" });
          } else {
            const first = Object.entries(map)[0];
            expect(resolved).toEqual({
              value: first?.[1] ?? "",
              locale: first?.[0],
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("storageLocale, applyHomeVars, landingDefault, and slugify uphold content and slug invariants", () => {
    // storageLocale global collapsing + isHomeFieldKey
    fc.assert(
      fc.property(
        fc.constantFrom(...HOME_FIELDS),
        fc.oneof(localeArb, lowerAlphaArb(2, 6)),
        (field, locale) => {
          expect(isHomeFieldKey(field.key)).toBe(true);
          expect(storageLocale(field.key, locale)).toBe(
            field.global ? GLOBAL_LOCALE : locale,
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
    expect(isHomeFieldKey("not.a.home.key")).toBe(false);
    expect(HOME_FIELD_KEYS.length).toBe(HOME_FIELDS.length);

    // applyHomeVars substitution & idempotence
    fc.assert(
      fc.property(
        fc.string({ maxLength: 30 }),
        fc.string({ maxLength: 30 }),
        (prefix, suffix) => {
          const input = `${prefix}{appTitle}${suffix}`;
          const applied = applyHomeVars(input);
          expect(applied).toContain(APP_TITLE);
          expect(applied).not.toContain("{appTitle}");
          expect(applyHomeVars(applied)).toBe(applied);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // landingDefault non-empty across all 8 locales & unknown locale fallback to English
    const textFields = HOME_FIELDS.filter((f) => f.kind !== "image");
    for (const field of textFields) {
      const enDefault = landingDefault("en", field.key);
      expect(enDefault?.trim().length).toBeGreaterThan(0);
      for (const loc of LOCALES) {
        const val = landingDefault(loc, field.key);
        expect(val?.trim().length, `landingDefault(${loc}, ${field.key})`).toBeGreaterThan(0);
      }
      expect(landingDefault("qaa-unknown", field.key)).toBe(enDefault);
    }

    // slugify idempotence, shape, and length <= 60
    fc.assert(
      fc.property(fc.string({ maxLength: 140 }), (title) => {
        const slug = slugify(title);
        expect(slug.length).toBeLessThanOrEqual(60);
        expect(slug === "" || /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)).toBe(
          true,
        );
        expect(slugify(slug)).toBe(slug);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("detectImageMimeType sniffs PNG/JPEG/GIF/WebP magic bytes and rejects SVG/HTML/truncated payloads", () => {
    const tailArb = fc.uint8Array({ maxLength: 24 });

    fc.assert(
      fc.property(
        tailArb,
        fc.uint8Array({ minLength: 4, maxLength: 4 }),
        fc.constantFrom(0x37, 0x39),
        (tail, riffSize, gifVersion) => {
          const png = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...tail,
          ]);
          const jpeg = new Uint8Array([0xff, 0xd8, 0xff, ...tail]);
          const gif = new Uint8Array([
            0x47, 0x49, 0x46, 0x38, gifVersion, 0x61, ...tail,
          ]);
          const webp = new Uint8Array([
            0x52, 0x49, 0x46, 0x46, ...riffSize, 0x57, 0x45, 0x42, 0x50, ...tail,
          ]);

          const results = [
            [png, "image/png"],
            [jpeg, "image/jpeg"],
            [gif, "image/gif"],
            [webp, "image/webp"],
          ] as const;

          for (const [bytes, expectedMime] of results) {
            const detected = detectImageMimeType(bytes);
            expect(detected).toBe(expectedMime);
            expect(isAllowedImageType(detected!)).toBe(true);
          }

          // Truncated headers are rejected
          expect(detectImageMimeType(png.slice(0, 7))).toBeNull();
          expect(detectImageMimeType(jpeg.slice(0, 2))).toBeNull();
          expect(detectImageMimeType(gif.slice(0, 5))).toBeNull();
          expect(detectImageMimeType(webp.slice(0, 11))).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // SVG / HTML / script payloads are always rejected
    const encoder = new TextEncoder();
    fc.assert(
      fc.property(
        fc.constantFrom(
          "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
          "<!DOCTYPE html><html><body>hi</body></html>",
          "<?xml version='1.0'?><svg/>",
          "<script>alert(1)</script>",
        ),
        fc.string({ maxLength: 20 }),
        (prefix, suffix) => {
          expect(
            detectImageMimeType(encoder.encode(`${prefix}${suffix}`)),
          ).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("isActiveDirectUploadHomeEditor implies isActiveHomeEditorRecord across all account records", () => {
    const recordArb: fc.Arbitrary<HomeEditorRecord | null | undefined> =
      fc.option(
        fc.record({
          id: safeIdArb(1, 16),
          role: fc.oneof(roleArb, fc.string({ maxLength: 12 })),
          canTranslate: fc.boolean(),
          suspendedAt: fc.option(boundedDateArb, { nil: null }),
          mergedIntoId: fc.option(safeIdArb(1, 12), { nil: null }),
          recoveryVoidedAt: fc.option(boundedDateArb, { nil: null }),
          emailVerifiedAt: fc.option(boundedDateArb, { nil: null }),
          mustChangePassword: fc.boolean(),
        }),
        { nil: null },
      );

    fc.assert(
      fc.property(recordArb, (user) => {
        const canEdit = isActiveHomeEditorRecord(user);
        const canUpload = isActiveDirectUploadHomeEditor(user);
        if (canUpload) {
          expect(canEdit).toBe(true);
          expect(["HEAD", "ADMIN"]).toContain(user?.role);
        }
        if (user?.role === "COORDINATOR") {
          expect(canUpload).toBe(false);
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("parseNewsPublishedAt round-trips date-only keys across IANA timezones and parseLandingEditorView restricts view tokens", () => {
    fc.assert(
      fc.property(isoDateKeyArb, ianaTimeZoneArb, (dateKey, timeZone) => {
        const instant = parseNewsPublishedAt(dateKey, timeZone);
        expect(instant).toBeInstanceOf(Date);
        expect(programDateKey(instant, timeZone)).toBe(dateKey);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    expect(() => parseNewsPublishedAt("not-a-date", "UTC")).toThrow(TRPCError);

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("pages"),
          fc.constant("sections"),
          fc.string({ maxLength: 20 }),
          fc.constant(null),
          fc.constant(undefined),
          fc.integer(),
        ),
        (val) => {
          const parsed = parseLandingEditorView(val);
          if (val === "pages" || val === "sections") {
            expect(parsed).toBe(val);
          } else {
            expect(parsed).toBeUndefined();
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("resolveSignedInLandingLinks and resolveSignedInLink enforce least-privilege non-leakage and legacy alias equivalence", () => {
    const labels: SignedInLandingLinkLabels = {
      enterTutor: "Enter Tutor",
      enterTutee: "Enter Tutee",
      enterCrew: "Enter Crew",
      enterAdmin: "Enter Admin",
      enterOverview: "Enter Overview",
      enterTranslations: "Enter Translations",
    };

    const nullableDateArb = fc.oneof(
      { weight: 4, arbitrary: fc.constant<Date | null>(null) },
      { weight: 1, arbitrary: boundedDateArb },
    );
    const nullableMergedIdArb = fc.oneof(
      { weight: 4, arbitrary: fc.constant<string | null>(null) },
      { weight: 1, arbitrary: safeIdArb(1, 10) },
    );
    const nonNullAccountArb: fc.Arbitrary<SignedInLandingAccount> = fc.record({
      role: roleArb,
      suspendedAt: nullableDateArb,
      mergedIntoId: nullableMergedIdArb,
      recoveryVoidedAt: nullableDateArb,
      studentId: fc.option(safeIdArb(1, 10), { nil: null }),
      tuteeMember: fc.boolean(),
      crewStatus: fc.option(fc.constantFrom("ACTIVE", "INACTIVE", "PENDING"), {
        nil: null,
      }),
      tutorId: fc.option(safeIdArb(1, 10), { nil: null }),
      tutorAccessRevoked: fc.boolean(),
      canTranslate: fc.boolean(),
      schoolDeparture: fc.option(
        fc.record({
          reason: fc.option(fc.constantFrom("GRADUATED", "TRANSFERRED"), {
            nil: null,
          }),
          observerRevoked: fc.boolean(),
          tutorDerived: fc.boolean(),
        }),
        { nil: null },
      ),
      tutor: fc.option(
        fc.record({
          status: fc.constantFrom("ACTIVE", "ARCHIVED", "PAUSED"),
        }),
        { nil: null },
      ),
    });
    const accountArb: fc.Arbitrary<SignedInLandingAccount | null> = fc.option(
      nonNullAccountArb,
      { nil: null },
    );

    const legacyAliasArb = fc.constantFrom(
      "/signup",
      "/tutee-signup",
      "/tutor-signup",
      "/crew-signup",
      "/viewer-signup",
    );
    const suffixArb = fc.constantFrom("", "?ref=home", "#top", "?a=1#sec");

    fc.assert(
      fc.property(
        accountArb,
        fc.boolean(),
        legacyAliasArb,
        suffixArb,
        (account, crewEnabled, legacyPath, suffix) => {
          const map = resolveSignedInLandingLinks({
            account,
            crewEnabled,
            labels,
          });

          if (
            !account ||
            account.suspendedAt ||
            account.mergedIntoId ||
            account.recoveryVoidedAt != null
          ) {
            expect(map.byPath).toEqual({});
          } else {
            // Least-privilege checks
            if (!crewEnabled) {
              expect(map.byPath["/crew"]).toBeUndefined();
            }
            if (account.role === "VIEWER") {
              expect(map.byPath["/tutee"]).toBeUndefined();
            }
            if (account.tutorAccessRevoked) {
              expect(map.byPath["/tutor"]).toBeUndefined();
            }
            const access = portalAccess(account);
            expect(Boolean(map.byPath["/viewer"])).toBe(
              access.canReadManagement,
            );
            if (map.byPath["/viewer"]) {
              expect(map.byPath["/viewer"].label).toBe(
                access.managementReadOnly
                  ? labels.enterOverview
                  : labels.enterAdmin,
              );
            }
          }

          // Least-privilege primary CTA invariant (issue #1187 / #1190):
          // `/signin` -> `/admin` always requires `portalAccess(account).canReadManagement === true`.
          if (map.byPath["/signin"]?.href === "/admin") {
            expect(account).not.toBeNull();
            expect(portalAccess(account!).canReadManagement).toBe(true);
          }

          // Invitation redemption is never rewritten
          expect(resolveSignedInLink("/register", map)).toBeNull();
          expect(resolveSignedInLink("/register-account", map)).toBeNull();
          // External and protocol-relative links are never rewritten
          expect(resolveSignedInLink("https://example.org/tutee", map)).toBeNull();
          expect(resolveSignedInLink("//evil.example/tutee", map)).toBeNull();

          // Legacy alias equivalence with shortSignupHref
          const fullLegacy = `${legacyPath}${suffix}`;
          expect(resolveSignedInLink(fullLegacy, map)).toEqual(
            resolveSignedInLink(shortSignupHref(fullLegacy), map),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Explicit recovery-voided isolation: even an otherwise-active staff/elevated account
    // with `recoveryVoidedAt != null` must yield `{ byPath: {} }` (issue #1187 / #1190).
    fc.assert(
      fc.property(
        nonNullAccountArb,
        boundedDateArb,
        fc.boolean(),
        (baseAccount, voidedAt, crewEnabled) => {
          const voidedAccount: SignedInLandingAccount = {
            ...baseAccount,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: voidedAt,
          };
          const map = resolveSignedInLandingLinks({
            account: voidedAccount,
            crewEnabled,
            labels,
          });
          expect(map).toEqual({ byPath: {} });
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ===========================================================================
// 5. About content, privacy policy, branding config, theme, email locale &
//    event title
// ===========================================================================
describe("about content, privacy policy, branding config, theme, email locale & event title", () => {
  it("getAboutContent and buildStarterAboutBlocks maintain 8-locale structural parity and safe valid blocks", () => {
    const enAbout = getAboutContent("en");
    expect(enAbout.lang).toBe("en");

    for (const loc of LOCALES) {
      const about = getAboutContent(loc);
      expect(about.lang).toBe(loc);
      expect(about.story.id).toBe(enAbout.story.id);
      expect(about.howItWorks.id).toBe(enAbout.howItWorks.id);
      expect(about.team.id).toBe(enAbout.team.id);
      expect(about.audiences.id).toBe(enAbout.audiences.id);
      expect(about.getInvolved.id).toBe(enAbout.getInvolved.id);
      expect(about.story.paragraphs).toHaveLength(
        enAbout.story.paragraphs.length,
      );
      expect(about.story.pillars).toHaveLength(enAbout.story.pillars.length);
      expect(about.howItWorks.facts).toHaveLength(
        enAbout.howItWorks.facts.length,
      );
      expect(about.howItWorks.admissionSteps).toHaveLength(
        enAbout.howItWorks.admissionSteps.length,
      );
      expect(about.team.roles.map((r) => r.id)).toEqual(
        enAbout.team.roles.map((r) => r.id),
      );
      expect(about.audiences.cards).toHaveLength(
        enAbout.audiences.cards.length,
      );
      if (loc !== "en") {
        expect(about.introduction).not.toBe(enAbout.introduction);
      }
    }

    fc.assert(
      fc.property(fc.string({ maxLength: 16 }), (loc) => {
        expect(getAboutContent(loc).lang).toBe(isLocale(loc) ? loc : "en");
      }),
      { numRuns: PROP_RUNS.fast },
    );

    const starterTitles = buildStarterAboutTitle();
    for (const loc of LOCALES) {
      expect(starterTitles[loc].trim().length).toBeGreaterThan(0);
    }

    const starterBlocks = buildStarterAboutBlocks();
    expect(layoutSchema.parse(starterBlocks)).toEqual(starterBlocks);
    for (const block of starterBlocks) {
      if (block.type === "BUTTONS") {
        for (const btn of block.buttons) {
          if (btn.href !== "") {
            expect(isSafeBlockHref(btn.href)).toBe(true);
          }
          for (const loc of LOCALES) {
            expect(btn.label[loc]?.trim().length).toBeGreaterThan(0);
          }
        }
      } else if (block.type === "RICH_TEXT") {
        for (const loc of LOCALES) {
          expect(block.text[loc]?.trim().length).toBeGreaterThan(0);
        }
      } else if (block.type === "COLUMNS") {
        for (const col of block.columns) {
          for (const leaf of col) {
            if (leaf.type === "RICH_TEXT") {
              for (const loc of LOCALES) {
                expect(leaf.text[loc]?.trim().length).toBeGreaterThan(0);
              }
            }
          }
        }
      }
    }
  });

  it("getPrivacyPolicy maintains 8-locale structural parity and valid revision date", () => {
    expect(PRIVACY_POLICY_UPDATED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const enPolicy = getPrivacyPolicy("en");
    expect(enPolicy.lang).toBe("en");

    for (const loc of LOCALES) {
      const policy = getPrivacyPolicy(loc);
      expect(policy.lang).toBe(loc);
      expect(policy.sections.map((s) => s.id)).toEqual(
        enPolicy.sections.map((s) => s.id),
      );
      enPolicy.sections.forEach((sec, idx) => {
        const locSec = policy.sections[idx]!;
        expect(locSec.title.trim().length).toBeGreaterThan(0);
        expect(locSec.paragraphs).toHaveLength(sec.paragraphs.length);
        for (const p of locSec.paragraphs) {
          expect(p.trim().length).toBeGreaterThan(0);
        }
      });
      if (loc !== "en") {
        expect(policy.title).not.toBe(enPolicy.title);
        expect(policy.introduction).not.toBe(enPolicy.introduction);
      }
    }

    fc.assert(
      fc.property(fc.string({ maxLength: 16 }), (loc) => {
        expect(getPrivacyPolicy(loc).lang).toBe(isLocale(loc) ? loc : "en");
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("resolveBranding enforces strict 5-key allowlist, ORG_NAME fallback to effective APP_TITLE, trimming, and idempotence", () => {
    const wsPadArb = fc.string({
      unit: fc.constantFrom(" ", "\t"),
      maxLength: 3,
    });
    const optPaddedArb = fc.option(
      fc
        .tuple(wsPadArb, fc.string({ maxLength: 20 }), wsPadArb)
        .map(([l, mid, r]) => `${l}${mid}${r}`),
      { nil: undefined },
    );

    fc.assert(
      fc.property(
        optPaddedArb,
        optPaddedArb,
        optPaddedArb,
        optPaddedArb,
        optPaddedArb,
        safeIdArb(8, 20),
        safeIdArb(8, 20),
        (
          appTitle,
          teamTitle,
          orgName,
          supportEmail,
          termLabel,
          secretKey,
          secretVal,
        ) => {
          const input = {
            APP_TITLE: appTitle,
            TEAM_TITLE: teamTitle,
            ORG_NAME: orgName,
            SUPPORT_EMAIL: supportEmail,
            PROGRAM_TERM_LABEL: termLabel,
            AUTH_SECRET: `SECRET_${secretVal}`,
            DATABASE_URL: `postgres://secret_${secretVal}`,
            [`EXTRA_${secretKey}`]: `LEAK_${secretVal}`,
          };

          const resolved = resolveBranding(input);

          // Strict 5-key allowlist
          expect(Object.keys(resolved).sort()).toEqual([
            "APP_TITLE",
            "ORG_NAME",
            "PROGRAM_TERM_LABEL",
            "SUPPORT_EMAIL",
            "TEAM_TITLE",
          ]);
          expect(JSON.stringify(resolved)).not.toContain(`SECRET_${secretVal}`);
          expect(JSON.stringify(resolved)).not.toContain(`LEAK_${secretVal}`);

          // Trimming and non-empty defaults
          for (const val of Object.values(resolved)) {
            expect(val).toBe(val.trim());
          }
          const expectedAppTitle =
            appTitle?.trim() ? appTitle.trim() : DEFAULT_BRANDING.APP_TITLE;
          expect(resolved.APP_TITLE).toBe(expectedAppTitle);

          // ORG_NAME falls back to effective APP_TITLE when blank/unset
          if (!orgName?.trim()) {
            expect(resolved.ORG_NAME).toBe(resolved.APP_TITLE);
          } else {
            expect(resolved.ORG_NAME).toBe(orgName.trim());
          }

          // Idempotence
          expect(resolveBranding(resolved)).toEqual(resolved);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isTheme, normalizeEmailLocale, emailLocaleFromHeaders, and eventTitle enforce strict validation and non-leakage", () => {
    // isTheme
    for (const theme of THEMES) {
      expect(isTheme(theme)).toBe(true);
    }
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 16 }),
          prototypeKeyArb,
          fc.constantFrom(...THEMES).map((t) => t.toUpperCase()),
          fc.constant(null),
          fc.constant(undefined),
        ),
        (candidate) => {
          const expected =
            typeof candidate === "string" &&
            (THEMES as readonly string[]).includes(candidate);
          expect(isTheme(candidate)).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // normalizeEmailLocale strict "zh"
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("zh"),
          fc.constant("ZH"),
          fc.constant("zh-CN"),
          fc.constant(" zh "),
          fc.string({ maxLength: 12 }),
          fc.integer(),
          fc.constant(null),
          fc.constant(undefined),
        ),
        (val) => {
          expect(normalizeEmailLocale(val)).toBe(
            val === "zh" ? "zh" : DEFAULT_EMAIL_LOCALE,
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // emailLocaleFromHeaders ignores Accept-Language and reads NEXT_LOCALE cookie only
    fc.assert(
      fc.property(
        fc.constantFrom("zh-CN,zh;q=0.9", "zh", "en-US,en;q=0.9", "fr-FR"),
        fc.option(fc.constantFrom("zh", "en", "es", "zh-CN", "ZH"), {
          nil: undefined,
        }),
        asciiPrintArb(2, 10),
        asciiPrintArb(2, 10),
        (acceptLanguage, cookieLocale, otherCookieName, otherCookieVal) => {
          fc.pre(otherCookieName !== "NEXT_LOCALE");
          const cookieParts = [`${otherCookieName}=${otherCookieVal}`];
          if (cookieLocale !== undefined) {
            cookieParts.push(`NEXT_LOCALE=${cookieLocale}`);
          }
          const headers = new Headers({
            "accept-language": acceptLanguage,
            cookie: cookieParts.join("; "),
          });
          expect(emailLocaleFromHeaders(headers)).toBe(
            cookieLocale === "zh" ? "zh" : "en",
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // eventTitle never leaks raw unknown operation, kind, or entity
    const dict: Record<string, string> = {
      "approvals.review.operations.home_setContent": "Update landing text",
      "approvals.review.entities.NewsPost": "News post",
      "eventTitles.DECISION": "Decision",
      "eventTitles.SUBMISSION": "Submission",
      "eventTitles.CANCELLATION": "Cancellation",
      "eventTitles.REVERSAL": "Reversal",
      "eventTitles.ATTEMPT": "Attempt",
      "eventTitles.ACTION": "Action",
    };
    const t = Object.assign(
      (key: string) => dict[key] ?? `MISSING:${key}`,
      {
        has: (key: string) => Object.prototype.hasOwnProperty.call(dict, key),
      },
    );

    fc.assert(
      fc.property(
        safeIdArb(6, 18),
        safeIdArb(6, 18),
        safeIdArb(6, 18),
        (rawOp, rawKind, rawEntity) => {
          const op = `secret_op_${rawOp}`;
          const kind = `secret_kind_${rawKind}`;
          const entity = `secret_entity_${rawEntity}`;
          const title = eventTitle(t, { operation: op, kind, entity });
          expect(title).toBe("Action");
          expect(title).not.toContain(op);
          expect(title).not.toContain(kind);
          expect(title).not.toContain(entity);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    expect(
      eventTitle(t, { operation: "home.setContent", kind: "ACTION", entity: "NewsPost" }),
    ).toBe("Update landing text");
    expect(
      eventTitle(t, { operation: "unknown.op", kind: "DECISION", entity: "NewsPost" }),
    ).toBe("Decision · News post");
  });
});

// ===========================================================================
// 6. Help center access, capture route, image budget, screenshot
//    copy/annotations & PDF helpers
// ===========================================================================
describe("help center access, capture route, image budget, screenshot copy/annotations & PDF helpers (884e0d28b / #867, 6de9e2a9d, 97cea5b46 / #912, #1179)", () => {
  it("helpAccess enforces public baseline, guest/merged/voided/unverified/mustChangePassword/revision/suspended gates, crew download gating, authority boundaries, and non-escalating downloads", () => {
    const accountArb: fc.Arbitrary<HelpAccessAccount | null> = fc.option(
      fc.record({
        role: roleArb,
        emailVerifiedAt: fc.option(boundedDateArb, { nil: null }),
        mustChangePassword: fc.boolean(),
        suspendedAt: fc.option(boundedDateArb, { nil: null }),
        mergedIntoId: fc.option(safeIdArb(1, 10), { nil: null }),
        recoveryVoidedAt: fc.option(boundedDateArb, { nil: null }),
        historyAccessRevision: fc.integer({ min: 0, max: 3 }),
        tutorAccessRevoked: fc.boolean(),
        tutor: fc.option(
          fc.record({
            status: fc.constantFrom("ACTIVE", "ARCHIVED", "PAUSED"),
          }),
          { nil: null },
        ),
        crewStatus: fc.option(fc.constantFrom("ACTIVE", "INACTIVE", "PENDING"), {
          nil: null,
        }),
        canTranslate: fc.boolean(),
        schoolDeparture: fc.option(
          fc.record({
            reason: fc.option(fc.constantFrom("GRADUATED", "TRANSFERRED"), {
              nil: null,
            }),
            observerRevoked: fc.boolean(),
            tutorDerived: fc.boolean(),
          }),
          { nil: null },
        ),
      }),
      { nil: null },
    );

    fc.assert(
      fc.property(
        accountArb,
        fc.boolean(),
        fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
        (account, crewEnabled, sessionRevision) => {
          const res = helpAccess(account, crewEnabled, sessionRevision);

          // "public" is always present
          expect(res.audiences).toContain("public");
          expect(res.downloadableAudiences).toContain("public");

          // Every viewable audience is downloadable
          for (const aud of res.audiences) {
            expect(res.downloadableAudiences).toContain(aud);
          }

          // Download never escalates admin or head
          expect(res.downloadableAudiences.includes("admin")).toBe(
            res.audiences.includes("admin"),
          );
          expect(res.downloadableAudiences.includes("head")).toBe(
            res.audiences.includes("head"),
          );

          const revisionMismatch =
            sessionRevision !== undefined &&
            (account?.historyAccessRevision ?? 0) !== sessionRevision;

          if (
            !account ||
            account.mergedIntoId ||
            account.recoveryVoidedAt ||
            !account.emailVerifiedAt ||
            account.mustChangePassword ||
            revisionMismatch
          ) {
            expect(res).toEqual({
              audiences: ["public"],
              downloadableAudiences: ["public"],
              canDownload: false,
              authenticated: false,
            });
            return;
          }

          if (account.suspendedAt) {
            expect(res).toEqual({
              audiences: ["public", "account"],
              downloadableAudiences: ["public", "account"],
              canDownload: false,
              authenticated: false,
            });
            return;
          }

          const staff = ["HEAD", "ADMIN", "COORDINATOR"].includes(account.role);
          expect(res.authenticated).toBe(true);
          expect(res.canDownload).toBe(staff);
          expect(res.audiences.includes("staff")).toBe(staff);
          expect(res.audiences.includes("head")).toBe(account.role === "HEAD");
          expect(res.audiences.includes("admin")).toBe(
            account.role === "HEAD" || account.role === "ADMIN",
          );
          expect(res.audiences.includes("translator")).toBe(
            translationAccess(account).enter,
          );
          if (!crewEnabled) {
            expect(res.audiences).not.toContain("crew");
            expect(res.downloadableAudiences).not.toContain("crew");
          } else if (staff) {
            expect(res.downloadableAudiences).toContain("crew");
          }
          if (account.tutorAccessRevoked || !account.tutor) {
            expect(res.audiences).not.toContain("tutor");
          }
          if (!staff) {
            expect(res.downloadableAudiences).toEqual(res.audiences);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("validatePublishedCaptureRoute is canonical & idempotent on valid routes and rejects unsafe routes without echoing secrets", () => {
    const accountAnchorArb = fc.constantFrom(
      "academic-details",
      "account-access",
      "account-password",
      "account-twofactor",
      "associated-emails",
      "notification-preferences",
      "tutor-membership",
    );
    const tutorAnchorArb = fc.constantFrom(
      "sessions",
      "room-schedule",
      "chair-interviews",
      "tutor-pairings",
      "tutor-preferences",
      "tutor-history",
    );
    const safeFirstSegArb = slugSegmentArb(2, 10).filter(
      (s) =>
        ![
          "api",
          "reports",
          "request-appeal",
          "reset-password",
          "register",
          "register-account",
          "history",
          "unsubscribe",
          "onboarding",
        ].includes(s),
    );

    const validRouteArb = fc.oneof(
      fc.constant("/"),
      fc.constant("/reports/service-hours/[private-link]"),
      fc.constant("/reports/service-hours/[private-link]/csv"),
      fc
        .tuple(safeFirstSegArb, fc.option(slugSegmentArb(1, 10), { nil: undefined }))
        .map(([a, b]) => (b ? `/${a}/${b}` : `/${a}`)),
      fc.constantFrom(...tuteeViews).map((v) => `/student?view=${v}`),
      fc.constantFrom("strings", "review").map((v) => `/localization?view=${v}`),
      fc
        .tuple(
          slugSegmentArb(2, 10),
          fc.integer({ min: 1, max: 20 }),
          fc.integer({ min: 1, max: 20 }),
        )
        .map(([slug, n, v]) => `/help/${slug}/screenshots/${n}?view=${v}`),
      fc
        .tuple(
          fc.constantFrom("/my-account", "/settings", "/admin/account", "/student"),
          accountAnchorArb,
        )
        .map(([p, anchor]) => `${p}#${anchor}`),
      fc
        .tuple(fc.constantFrom("/dashboard", "/schedule"), tutorAnchorArb)
        .map(([p, anchor]) => `${p}#${anchor}`),
      fc.constant("/admin/applications#interview-records"),
      fc
        .tuple(
          slugSegmentArb(2, 10),
          fc.oneof(
            fc.constant("walkthrough"),
            fc.integer({ min: 1, max: 30 }).map((n) => `step-${n}`),
          ),
        )
        .map(([slug, anchor]) => `/help/${slug}#${anchor}`),
    );

    fc.assert(
      fc.property(validRouteArb, (route) => {
        const validated = validatePublishedCaptureRoute(route);
        expect(validated).toBe(route);
        expect(validatePublishedCaptureRoute(validated)).toBe(route);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Unsafe routes rejected with zero secret echo
    const privatePrefixArb = fc.constantFrom(
      "/api/",
      "/request-appeal/",
      "/reset-password/",
      "/register/",
      "/register-account/",
      "/history/claim/",
      "/unsubscribe/",
      "/onboarding/email/",
      "/reports/service-hours/",
      "//evil.example/",
      "/foo\\",
      "/%61dmin/",
      "/student?token=",
    );

    fc.assert(
      fc.property(privatePrefixArb, safeIdArb(8, 24), (prefix, token) => {
        const secret = `CAP_SECRET_${token}`;
        const submitted = `${prefix}${secret}`;
        let caught: unknown;
        try {
          validatePublishedCaptureRoute(submitted);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).not.toContain(secret);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    expect(() => validatePublishedCaptureRoute("/api")).toThrow();
  });

  it("resolveHelpImageBudget clamps all bounds and encodeWithinBudget steps down and terminates cleanly", async () => {
    const rawEnvValArb = fc.option(
      fc.oneof(
        fc.integer({ min: -50, max: 5000 }).map(String),
        fc.constantFrom("", "NaN", "85.5", "Infinity", "abc"),
      ),
      { nil: undefined },
    );

    fc.assert(
      fc.property(
        fc.record({
          HELP_IMAGE_QUALITY: rawEnvValArb,
          HELP_IMAGE_MIN_QUALITY: rawEnvValArb,
          HELP_IMAGE_MAX_KB: rawEnvValArb,
          HELP_IMAGE_MAX_WIDTH: rawEnvValArb,
          HELP_IMAGE_CROP_PADDING_PX: rawEnvValArb,
        }),
        (env) => {
          const budget = resolveHelpImageBudget(env);
          expect(budget.quality).toBeGreaterThanOrEqual(50);
          expect(budget.quality).toBeLessThanOrEqual(98);
          expect(budget.minQuality).toBeGreaterThanOrEqual(45);
          expect(budget.minQuality).toBeLessThanOrEqual(budget.quality);
          expect(budget.maxFileBytes).toBeGreaterThanOrEqual(20_000);
          expect(budget.maxFileBytes).toBeLessThanOrEqual(500_000);
          expect(budget.maxFileBytes % 1000).toBe(0);
          expect(budget.maxWidth).toBeGreaterThanOrEqual(640);
          expect(budget.maxWidth).toBeLessThanOrEqual(1920);
          expect(budget.cropPaddingPx).toBeGreaterThanOrEqual(0);
          expect(budget.cropPaddingPx).toBeLessThanOrEqual(96);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 50, max: 98 }),
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: 100, max: 5000 }),
        fc.integer({ min: 1, max: 200 }),
        async (quality, spread, maxFileBytes, bytesPerQuality) => {
          const minQuality = Math.max(45, quality - spread);
          const seenQualities: number[] = [];
          const res = await encodeWithinBudget(
            async (q) => {
              seenQualities.push(q);
              return Buffer.alloc(q * bytesPerQuality);
            },
            { quality, minQuality, maxFileBytes },
          );

          const maxSteps = Math.ceil((quality - minQuality) / 3) + 1;
          expect(seenQualities.length).toBeGreaterThanOrEqual(1);
          expect(seenQualities.length).toBeLessThanOrEqual(maxSteps);
          expect(seenQualities[0]).toBe(quality);
          expect(res.quality).toBe(seenQualities.at(-1));
          expect(res.quality).toBeGreaterThanOrEqual(minQuality);
          expect(res.quality).toBeLessThanOrEqual(quality);
          expect(res.bytes.length).toBe(res.quality * bytesPerQuality);

          for (let i = 1; i < seenQualities.length; i++) {
            const prev = seenQualities[i - 1]!;
            const curr = seenQualities[i]!;
            expect(curr).toBeLessThan(prev);
            expect(prev - curr).toBeLessThanOrEqual(3);
          }
          if (res.quality > minQuality) {
            expect(res.bytes.length).toBeLessThanOrEqual(maxFileBytes);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("stepForCaptureView, validateScreenshotState, getDisplayCallouts, validateHelpCallouts, and layoutHelpCallouts enforce annotation invariants", () => {
    const makeShot = (
      overrides: Partial<HelpScreenshot> = {},
    ): HelpScreenshot => ({
      id: "sample-shot",
      file: "sample-shot.en.jpg",
      route: "/about",
      locale: "en",
      capturedAt: "2026-11-15T00:00:00Z",
      viewport: { width: 1280, height: 800 },
      role: "PUBLIC",
      sha256: "a".repeat(64),
      ...overrides,
    });

    // stepForCaptureView strips callouts on supplemental views (!== 1)
    const sampleCallout: HelpCallout = {
      bounds: { x: 0.15, y: 0.2, width: 0.14, height: 0.06 },
      label: { en: "Open menu", zh: "打开菜单" },
    };
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10 }), (view) => {
        const step: HelpStep = {
          title: { en: "Open panel", zh: "打开面板" },
          body: { en: "Choose an option.", zh: "选择一个选项。" },
          callouts: [sampleCallout],
        };
        const resolved = stepForCaptureView(step, view);
        if (view === 1) {
          expect(resolved).toBe(step);
          expect(resolved.callouts).toEqual([sampleCallout]);
        } else {
          expect(resolved.callouts).toBeUndefined();
          expect(resolved.title).toEqual(step.title);
          expect(resolved.body).toEqual(step.body);
        }
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // validateScreenshotState
    fc.assert(
      fc.property(
        nonBlankTextArb(1, 20),
        nonBlankTextArb(1, 20),
        (enState, zhState) => {
          expect(() =>
            validateScreenshotState({ id: "s", locale: "en", state: undefined }),
          ).not.toThrow();
          expect(() =>
            validateScreenshotState({
              id: "s",
              locale: "en",
              state: { en: enState, zh: zhState },
            }),
          ).not.toThrow();
          expect(() =>
            validateScreenshotState({
              id: "s",
              locale: "en",
              state: { en: "   ", zh: zhState },
            }),
          ).toThrow();
          expect(() =>
            validateScreenshotState({
              id: "s",
              locale: "en",
              state: { en: enState, zh: "" },
            }),
          ).toThrow();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // getDisplayCallouts deduplicates by normalized label & effective bounds and drops omitFromGuide
    fc.assert(
      fc.property(
        fc.constantFrom<HelpLocale>("en", "zh"),
        fc.uniqueArray(lowerAlphaArb(3, 12), { minLength: 3, maxLength: 3 }),
        (locale, [labelA, labelB, labelC]) => {
          if (!labelA || !labelB || !labelC) return;
          const callouts: HelpCallout[] = [
            {
              bounds: { x: 0.1, y: 0.1, width: 0.1, height: 0.05 },
              label: { en: labelA, zh: labelA },
            },
            {
              // Duplicate label (different casing/punctuation)
              bounds: { x: 0.3, y: 0.1, width: 0.1, height: 0.05 },
              label: {
                en: `${labelA.toUpperCase()}!`,
                zh: `${labelA.toUpperCase()}!`,
              },
            },
            {
              // Duplicate bounds with distinct label
              bounds: { x: 0.1, y: 0.1, width: 0.1, height: 0.05 },
              label: { en: labelB, zh: labelB },
            },
            {
              // Omitted from guide
              bounds: { x: 0.6, y: 0.6, width: 0.1, height: 0.05 },
              label: { en: `${labelB} unique`, zh: `${labelB} unique` },
              omitFromGuide: true,
            },
            {
              // Second distinct surviving callout (rules out trivial slice(0, 1))
              bounds: { x: 0.4, y: 0.4, width: 0.12, height: 0.05 },
              label: { en: labelC, zh: labelC },
            },
          ];
          const step: HelpStep = {
            title: { en: "Step", zh: "步骤" },
            body: { en: "Do this.", zh: "执行此操作。" },
            callouts,
          };
          const displayed = getDisplayCallouts(step, makeShot({ locale }), locale);
          expect(displayed).toEqual([callouts[0], callouts[4]]);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // validateHelpCallouts rejects >12 or out-of-bounds callouts
    const thirteen = Array.from({ length: 13 }, (_, idx) => ({
      bounds: { x: 0.05, y: 0.05 * idx, width: 0.04, height: 0.04 },
      label: { en: `Item ${idx}`, zh: `项目 ${idx}` },
    }));
    expect(() => validateHelpCallouts(thirteen)).toThrow();
    expect(() =>
      validateHelpCallouts([
        {
          bounds: { x: 0.9, y: 0.1, width: 0.2, height: 0.05 },
          label: { en: "Overflow", zh: "越界" },
        },
      ]),
    ).toThrow();

    // layoutHelpCallouts keeps every badge strictly inside image bounds & non-overlapping
    const quadrantSpecs = [
      { xMin: 15, xMax: 24, yMin: 18, yMax: 28 },
      { xMin: 60, xMax: 68, yMin: 18, yMax: 28 },
      { xMin: 15, xMax: 24, yMin: 62, yMax: 70 },
    ] as const;

    fc.assert(
      fc.property(
        fc.integer({ min: 800, max: 1600 }),
        fc.integer({ min: 700, max: 1200 }),
        fc.constantFrom<HelpLocale>("en", "zh"),
        fc.boolean(),
        fc.integer({ min: 1, max: 3 }),
        fc.array(fc.integer({ min: 0, max: 8 }), { minLength: 3, maxLength: 3 }),
        fc.array(fc.integer({ min: 0, max: 8 }), { minLength: 3, maxLength: 3 }),
        (width, height, locale, inlineLabels, count, dxArr, dyArr) => {
          const callouts: HelpCallout[] = [];
          for (let i = 0; i < count; i++) {
            const q = quadrantSpecs[i]!;
            const x = (q.xMin + (dxArr[i] ?? 0)) / 100;
            const y = (q.yMin + (dyArr[i] ?? 0)) / 100;
            callouts.push({
              bounds: { x, y, width: 0.12, height: 0.06 },
              label: { en: `Control ${i + 1}`, zh: `控件 ${i + 1}` },
            });
          }
          validateHelpCallouts(callouts);

          const step: HelpStep = {
            title: { en: "Inspect", zh: "检查" },
            body: { en: "Review marked targets.", zh: "查看标注目标。" },
            callouts,
          };
          const shot = makeShot({ locale, viewport: { width, height } });
          const layouts = layoutHelpCallouts(step, shot, locale, inlineLabels);

          expect(layouts).toHaveLength(count);
          layouts.forEach((layout, idx) => {
            expect(layout.number).toBe(idx + 1);
            const b = layout.targetBadge;
            expect(b.x - b.radius).toBeGreaterThanOrEqual(2 - 1e-6);
            expect(b.y - b.radius).toBeGreaterThanOrEqual(2 - 1e-6);
            expect(b.x + b.radius).toBeLessThanOrEqual(width - 2 + 1e-6);
            expect(b.y + b.radius).toBeLessThanOrEqual(height - 2 + 1e-6);
            if (layout.showLabel) {
              expect(layout.label.x).toBeGreaterThanOrEqual(0);
              expect(layout.label.y).toBeGreaterThanOrEqual(0);
              expect(layout.label.x + layout.label.width).toBeLessThanOrEqual(
                width + 1e-6,
              );
              expect(layout.label.y + layout.label.height).toBeLessThanOrEqual(
                height + 1e-6,
              );
            }
          });

          // Pairwise non-overlap between badges
          for (let i = 0; i < layouts.length; i++) {
            for (let j = i + 1; j < layouts.length; j++) {
              const a = layouts[i]!.targetBadge;
              const b = layouts[j]!.targetBadge;
              expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(
                a.radius + b.radius + 2 - 1e-5,
              );
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("screenshotPath rejects traversal, pdfImageHeight respects bounds, and formatDownloadFilenameStamp emits strict ASCII", () => {
    const baseShot: HelpScreenshot = {
      id: "shot",
      file: "shot.en.jpg",
      route: "/about",
      locale: "en",
      capturedAt: "2026-11-15T00:00:00Z",
      viewport: { width: 1280, height: 800 },
      role: "PUBLIC",
      sha256: "a".repeat(64),
    };

    // Valid manifest filenames resolve under docs/guides/help/assets
    const assetsRoot = path.join(process.cwd(), "docs/guides/help/assets");
    fc.assert(
      fc.property(
        slugSegmentArb(1, 16),
        fc.constantFrom<HelpLocale>("en", "zh"),
        (stem, loc) => {
          const file = `${stem}.${loc}.jpg`;
          const resolved = screenshotPath({ ...baseShot, file });
          expect(resolved).toBe(path.join(assetsRoot, file));
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Traversal and non-allowlisted filenames are rejected
    const badFileArb = fc.oneof(
      slugSegmentArb(1, 10).map((s) => `../${s}.en.jpg`),
      slugSegmentArb(1, 10).map((s) => `..\\${s}.en.jpg`),
      slugSegmentArb(1, 10).map((s) => `/etc/${s}.en.jpg`),
      slugSegmentArb(1, 10).map((s) => `${s}.fr.jpg`),
      slugSegmentArb(1, 10).map((s) => `${s}.en.png`),
      slugSegmentArb(1, 10).map((s) => `${s.toUpperCase()}A.en.jpg`),
      fc.constant(".en.jpg"),
      fc.constant("a/b.en.jpg"),
    );
    fc.assert(
      fc.property(badFileArb, (badFile) => {
        expect(() => screenshotPath({ ...baseShot, file: badFile })).toThrow();
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // pdfImageHeight bounds
    fc.assert(
      fc.property(
        fc.integer({ min: 200, max: 2000 }),
        fc.integer({ min: 200, max: 4000 }),
        fc.integer({ min: 200, max: 600 }),
        fc.integer({ min: 400, max: 900 }),
        fc.option(
          fc.constantFrom(
            "viewport" as const,
            "full-page" as const,
            "cropped" as const,
          ),
          { nil: undefined },
        ),
        (vw, vh, contentWidth, maxPageHeight, captureMode) => {
          const h = pdfImageHeight(
            { width: vw, height: vh },
            contentWidth,
            maxPageHeight,
            captureMode,
          );
          const natural = (contentWidth * vh) / vw;
          const isTall = captureMode === "full-page" || vh / vw > 1.05;
          const cap = isTall ? Math.max(300, maxPageHeight - 110) : 300;
          expect(Number.isFinite(h)).toBe(true);
          expect(h).toBeGreaterThan(0);
          expect(h).toBeLessThanOrEqual(natural + 1e-9);
          expect(h).toBeLessThanOrEqual(cap + 1e-9);
          expect(h).toBeCloseTo(Math.min(cap, natural), 9);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // formatDownloadFilenameStamp strict ASCII & timezone date consistency
    fc.assert(
      fc.property(boundedDateArb, ianaTimeZoneArb, (date, timeZone) => {
        const stamp = formatDownloadFilenameStamp(date, timeZone);
        expect(stamp).toMatch(/^\d{4}-\d{2}-\d{2}-\d{4}$/);
        expect(stamp.slice(0, 10)).toBe(programDateKey(date, timeZone));
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("applyClientMessageOverrides is copy-on-write, last-write-wins, and immune to prototype pollution", () => {
    const safeSegmentArb = fc.constantFrom(
      "nav",
      "home",
      "about",
      "alpha",
      "beta",
      "gamma",
    );
    const safePathArb = fc
      .array(safeSegmentArb, { minLength: 1, maxLength: 3 })
      .map((parts) => parts.join("."));
    const unsafeSegmentArb = fc.constantFrom(
      "__proto__",
      "constructor",
      "prototype",
      "",
    );
    const unsafePathArb = fc.oneof(
      fc.constantFrom(
        "__proto__.polluted",
        "constructor.prototype.polluted",
        "nav.__proto__.polluted",
        "nav.constructor.prototype.polluted",
        "nav..polluted",
        ".polluted",
        "polluted.",
      ),
      fc
        .tuple(safeSegmentArb, unsafeSegmentArb, fc.constant("polluted"))
        .map(([a, bad, b]) => `${a}.${bad}.${b}`),
    );
    const unsafeKeySet = new Set(["__proto__", "constructor", "prototype"]);

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            key: fc.oneof(safePathArb, unsafePathArb),
            value: fc.string({ maxLength: 24 }),
          }),
          { minLength: 0, maxLength: 18 },
        ),
        (rows) => {
          const base = {
            nav: { home: "Home", about: "About" },
            untouched: { title: "Keep" },
          };
          const snapshot = structuredClone(base);
          const result = applyClientMessageOverrides(base, rows);

          // Reference model: last-write-wins for valid dot paths, skipping any unsafe/empty segment.
          const expected: Record<string, unknown> = structuredClone(base);
          for (const { key, value } of rows) {
            const parts = key.split(".");
            if (parts.some((p) => !p || unsafeKeySet.has(p))) continue;
            let cursor = expected;
            for (let i = 0; i < parts.length - 1; i++) {
              const part = parts[i]!;
              const existing = cursor[part];
              if (
                existing &&
                typeof existing === "object" &&
                !Array.isArray(existing)
              ) {
                cursor = existing as Record<string, unknown>;
              } else {
                const branch: Record<string, unknown> = {};
                cursor[part] = branch;
                cursor = branch;
              }
            }
            cursor[parts[parts.length - 1]!] = value;
          }

          // Exact last-write-wins equivalence and base immutability.
          expect(result).toEqual(expected);
          expect(base).toEqual(snapshot);
          if (rows.length === 0) {
            expect(result).toBe(base);
          } else {
            // Untouched subtree keeps copy-on-write referential sharing.
            expect((result as Record<string, unknown>).untouched).toBe(
              base.untouched,
            );
          }

          // Prototype pollution must never leak onto Object.prototype or change result's prototype.
          expect(Object.prototype).not.toHaveProperty("polluted");
          expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("overlayPendingStringDrafts clears blank/base-matching Reset drafts, isolates locales, and handles prototype keys safely (#1033)", () => {
    const keyArb = fc.constantFrom(
      "nav.home",
      "nav.about",
      "common.save",
      "toString",
      "constructor",
      "__proto__",
    );
    const localeArb = fc.constantFrom("en", "zh", "es");
    const enFlat: Record<string, string> = {
      "nav.home": "Home",
      "nav.about": "About",
      "common.save": "Save",
    };
    const zhFlat: Record<string, string> = {
      "nav.home": "首页",
      "common.save": "保存",
    };

    fc.assert(
      fc.property(
        fc.array(fc.tuple(keyArb, fc.string({ minLength: 1, maxLength: 16 })), {
          maxLength: 6,
        }),
        fc.array(
          fc.oneof(
            fc.record({
              payload: fc.record({
                locale: localeArb,
                key: keyArb,
                value: fc.oneof(
                  fc.constant(""),
                  fc.constant("   "),
                  fc.constant("首页"),
                  fc.constant("About"),
                  fc.constant("Save"),
                  fc.string({ minLength: 1, maxLength: 16 }),
                ),
              }),
            }),
            fc.constant({ payload: { invalid: true } }),
          ),
          { maxLength: 12 },
        ),
        (initialEntries, drafts) => {
          const targetLocale = "zh";
          const actual = new Map<string, string>(initialEntries);
          const expected = new Map<string, string>(initialEntries);

          overlayPendingStringDrafts(
            actual,
            drafts,
            targetLocale,
            enFlat,
            zhFlat,
          );

          for (const draft of drafts) {
            const p = draft.payload as Record<string, unknown>;
            if (
              typeof p.locale !== "string" ||
              typeof p.key !== "string" ||
              typeof p.value !== "string" ||
              p.locale !== targetLocale
            ) {
              continue;
            }
            const base =
              (Object.hasOwn(zhFlat, p.key) ? zhFlat[p.key] : undefined) ??
              (Object.hasOwn(enFlat, p.key) ? enFlat[p.key] : undefined) ??
              "";
            if (!p.value.trim() || p.value === base) {
              expected.delete(p.key);
            } else {
              expected.set(p.key, p.value);
            }
          }

          expect(Array.from(actual.entries()).sort()).toEqual(
            Array.from(expected.entries()).sort(),
          );
          // No target-locale Reset draft can ever leave an empty string override behind.
          for (const [key, value] of actual.entries()) {
            const touchedByTarget = drafts.some((d) => {
              const p = d.payload as Record<string, unknown>;
              return p.locale === targetLocale && p.key === key;
            });
            if (touchedByTarget) {
              expect(value.trim().length).toBeGreaterThan(0);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("generation counters prevent stale in-flight cache fills across arbitrary read/invalidation interleavings (#1114)", async () => {
    type Op =
      | { kind: "start"; target: "en" | "zh" | "fr" }
      | { kind: "resolve"; idx: number }
      | { kind: "invalidate"; target: "en" | "zh" | "fr" | "ALL" }
      | { kind: "fresh"; target: "en" | "zh" | "fr" };

    const targetArb = fc.constantFrom<"en" | "zh" | "fr">("en", "zh", "fr");
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      targetArb.map((target) => ({ kind: "start" as const, target })),
      fc.integer({ min: 0, max: 6 }).map((idx) => ({ kind: "resolve" as const, idx })),
      fc
        .constantFrom<"en" | "zh" | "fr" | "ALL">("en", "zh", "fr", "ALL")
        .map((target) => ({ kind: "invalidate" as const, target })),
      targetArb.map((target) => ({ kind: "fresh" as const, target })),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 4, maxLength: 24 }),
        async (ops) => {
          setHomeCacheEnabledForTest(true);
          setMessageOverridesCacheEnabledForTest(true);
          const rootDb = { $connect: () => undefined };

          try {
            let homeVersion = 0;
            let lastHomeInvalidationVersion = 0;
            const pendingHome: Array<{
              promise: Promise<number>;
              resolve: () => void;
            }> = [];

            const localeVersion: Record<"en" | "zh" | "fr", number> = {
              en: 0,
              zh: 0,
              fr: 0,
            };
            const lastLocaleInvVersion: Record<"en" | "zh" | "fr", number> = {
              en: 0,
              zh: 0,
              fr: 0,
            };
            const pendingOverrides: Array<{
              promise: Promise<readonly MessageOverrideRow[]>;
              resolve: () => void;
            }> = [];

            for (const op of ops) {
              if (op.kind === "start") {
                const snapHomeV = homeVersion;
                let resHome: ((v: number) => void) | undefined;
                const pHome = readCachedHomeData(
                  rootDb,
                  `page:${op.target}`,
                  () => new Promise<number>((r) => { resHome = r; }),
                  30_000,
                );
                if (typeof resHome === "function") {
                  const finish = resHome;
                  pendingHome.push({
                    promise: pHome,
                    resolve: () => finish(snapHomeV),
                  });
                } else {
                  const hit = await pHome;
                  expect(hit).toBeGreaterThanOrEqual(lastHomeInvalidationVersion);
                }

                const snapLocV = localeVersion[op.target];
                let resLoc: ((rows: MessageOverrideRow[]) => void) | undefined;
                const pLoc = readCachedMessageOverrides(
                  op.target,
                  () =>
                    new Promise<MessageOverrideRow[]>((r) => {
                      resLoc = r;
                    }),
                );
                if (typeof resLoc === "function") {
                  const finishLoc = resLoc;
                  pendingOverrides.push({
                    promise: pLoc,
                    resolve: () => finishLoc([{ key: "v", value: String(snapLocV) }]),
                  });
                } else {
                  const hit = await pLoc;
                  expect(Number(hit[0]?.value ?? "0")).toBeGreaterThanOrEqual(
                    lastLocaleInvVersion[op.target],
                  );
                }
              } else if (op.kind === "resolve") {
                if (pendingHome.length > 0) {
                  const item = pendingHome.splice(op.idx % pendingHome.length, 1)[0]!;
                  item.resolve();
                  await item.promise;
                }
                if (pendingOverrides.length > 0) {
                  const item = pendingOverrides.splice(
                    op.idx % pendingOverrides.length,
                    1,
                  )[0]!;
                  item.resolve();
                  await item.promise;
                }
              } else if (op.kind === "invalidate") {
                homeVersion += 1;
                invalidateHomeCache();
                lastHomeInvalidationVersion = homeVersion;

                if (op.target === "ALL") {
                  for (const loc of ["en", "zh", "fr"] as const) {
                    localeVersion[loc] += 1;
                    lastLocaleInvVersion[loc] = localeVersion[loc];
                  }
                  invalidateMessageOverridesCache();
                } else {
                  localeVersion[op.target] += 1;
                  lastLocaleInvVersion[op.target] = localeVersion[op.target];
                  invalidateMessageOverridesCache(op.target);
                }
              } else {
                const observedHome = await readCachedHomeData(
                  rootDb,
                  `page:${op.target}`,
                  async () => homeVersion,
                  30_000,
                );
                expect(observedHome).toBeGreaterThanOrEqual(
                  lastHomeInvalidationVersion,
                );

                const observedLoc = await readCachedMessageOverrides(
                  op.target,
                  async () => [
                    { key: "v", value: String(localeVersion[op.target]) },
                  ],
                );
                expect(Number(observedLoc[0]?.value ?? "0")).toBeGreaterThanOrEqual(
                  lastLocaleInvVersion[op.target],
                );
              }
            }

            for (const item of pendingHome) {
              item.resolve();
              await item.promise;
            }
            for (const item of pendingOverrides) {
              item.resolve();
              await item.promise;
            }

            for (const loc of ["en", "zh", "fr"] as const) {
              expect(
                await readCachedHomeData(
                  rootDb,
                  `page:${loc}`,
                  async () => homeVersion,
                  30_000,
                ),
              ).toBeGreaterThanOrEqual(lastHomeInvalidationVersion);
              const rows = await readCachedMessageOverrides(loc, async () => [
                { key: "v", value: String(localeVersion[loc]) },
              ]);
              expect(Number(rows[0]?.value ?? "0")).toBeGreaterThanOrEqual(
                lastLocaleInvVersion[loc],
              );
            }
          } finally {
            setHomeCacheEnabledForTest(false);
            setMessageOverridesCacheEnabledForTest(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("readCachedMessageOverrides anchors TTL to read start time across arbitrary query durations (#1260)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("en", "zh", "fr", "pt-br"),
        fc.integer({ min: 0, max: 45_000 }),
        fc.string({ minLength: 1, maxLength: 24 }),
        async (locale, queryDurationMs, overrideValue) => {
          vi.useFakeTimers();
          vi.setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
          setMessageOverridesCacheEnabledForTest(true);
          try {
            let resolveQuery!: (rows: MessageOverrideRow[]) => void;
            const pending = readCachedMessageOverrides(
              locale,
              () =>
                new Promise<MessageOverrideRow[]>((resolve) => {
                  resolveQuery = resolve;
                }),
            );
            vi.advanceTimersByTime(queryDurationMs);
            resolveQuery([{ key: "common.save", value: overrideValue }]);
            const returned = await pending;
            expect(returned).toEqual([
              { key: "common.save", value: overrideValue },
            ]);

            const remainingMs = 30_000 - queryDurationMs;
            if (remainingMs <= 0) {
              expect(getCachedMessageOverrides(locale)).toBeNull();
            } else {
              vi.advanceTimersByTime(remainingMs - 1);
              expect(getCachedMessageOverrides(locale)).toEqual([
                { key: "common.save", value: overrideValue },
              ]);
              vi.advanceTimersByTime(1);
              expect(getCachedMessageOverrides(locale)).toBeNull();
            }
          } finally {
            setMessageOverridesCacheEnabledForTest(false);
            vi.useRealTimers();
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("pickAccountReviewClientMessages preserves every account-review leaf without leaking unrelated admin keys (#1296)", () => {
    const accountReviewSet = new Set<string>(
      ACCOUNT_REVIEW_CLIENT_MESSAGE_NAMESPACES,
    );
    const strippedAdminNamespaces = ADMIN_ONLY_CLIENT_MESSAGE_NAMESPACES.filter(
      (ns) => ns !== "admin" && ns !== "notificationLocks" && !accountReviewSet.has(ns),
    );
    const allowedNotificationLockKeys = ["reload", "loadFailed"] as const;
    const allowedRoomKeys = [
      "noReason",
      "reviewUnavailable",
      "reviewSummary",
      "reviewRoom",
      "reviewRoomUnavailable",
      "reviewRemove",
      "reviewCurrent",
      "reviewProposed",
    ] as const;
    const allowedProgramEffectKeys = [
      "effectTutees",
      "effectPairings",
      "effectReactivate",
      "effectHoursReset",
      "effectHoursKeep",
    ] as const;
    const allowedRecipientKeys = [
      "button",
      "include",
      "exclude",
      "mode",
      "grades",
      "statuses",
      "subjects",
      "assignment",
      "all",
      "filtered",
      "specific",
      "any",
      "with",
      "without",
    ] as const;

    const secretKeyArb = fc
      .string({ minLength: 1, maxLength: 18 })
      .filter(
        (key) =>
          !/^(?:__proto__|constructor|prototype)$/.test(key) &&
          !(allowedNotificationLockKeys as readonly string[]).includes(key) &&
          !(allowedRoomKeys as readonly string[]).includes(key) &&
          !(allowedProgramEffectKeys as readonly string[]).includes(key) &&
          key !== "features" &&
          !(allowedRecipientKeys as readonly string[]).includes(key) &&
          !["users", "cards", "adjustments", "interventions", "requests", "program", "rooms", "announcements"].includes(key),
      );

    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 24 }),
        fc.dictionary(secretKeyArb, fc.string({ maxLength: 16 }), {
          minKeys: 1,
          maxKeys: 4,
          noNullPrototype: true,
        }),
        (token, extraAdminSecrets) => {
          const notificationLocks: Record<string, string> = {
            ...extraAdminSecrets,
            deliveryTab: `secret-delivery-${token}`,
            readOnly: `secret-readonly-${token}`,
          };
          for (const key of allowedNotificationLockKeys) {
            notificationLocks[key] = `lock-${key}-${token}`;
          }

          const rooms: Record<string, string> = {
            ...extraAdminSecrets,
            addRoom: `secret-add-room-${token}`,
            adminHelp: `secret-admin-help-${token}`,
          };
          for (const key of allowedRoomKeys) {
            rooms[key] = `room-${key}-${token}`;
          }

          const program: Record<string, unknown> = {
            ...extraAdminSecrets,
            refreshButton: `secret-refresh-${token}`,
            features: { on: `on-${token}`, off: `off-${token}` },
          };
          for (const key of allowedProgramEffectKeys) {
            program[key] = `program-${key}-${token}`;
          }

          const recipients: Record<string, string> = {
            ...extraAdminSecrets,
            overrideHelp: `secret-override-${token}`,
            frozenCount: `secret-frozen-${token}`,
          };
          for (const key of allowedRecipientKeys) {
            recipients[key] = `recip-${key}-${token}`;
          }

          const catalog: Record<string, unknown> = {
            common: { save: `save-${token}` },
            notificationLocks,
            admin: {
              ...extraAdminSecrets,
              users: { roles: { ADMIN: `admin-${token}` }, secretUserKey: "x" },
              program,
              rooms,
              announcements: {
                recipients,
                secretAnnouncementKey: `secret-ann-${token}`,
              },
              audit: { secretAuditKey: `secret-audit-${token}` },
            },
          };
          for (const ns of ACCOUNT_REVIEW_CLIENT_MESSAGE_NAMESPACES) {
            catalog[ns] = { marker: `${ns}-${token}` };
          }
          for (const ns of strippedAdminNamespaces) {
            catalog[ns] = { secret: `${ns}-${token}` };
          }

          const messages = catalog as AbstractIntlMessages;
          const signedIn = pickSignedInClientMessages(messages);
          const delta = pickAccountReviewClientMessages(messages);

          // Standard signed-in bundle never leaks notificationLocks or admin review subtrees.
          expect(Object.hasOwn(signedIn, "notificationLocks")).toBe(false);
          const signedInAdmin = signedIn.admin as Record<string, unknown>;
          expect(Object.hasOwn(signedInAdmin, "program")).toBe(false);
          expect(Object.hasOwn(signedInAdmin, "rooms")).toBe(false);
          expect(Object.hasOwn(signedInAdmin, "announcements")).toBe(false);

          // Account-review delta preserves every allowlisted leaf verbatim and strips everything else.
          const deltaLocks = delta.notificationLocks as Record<string, unknown>;
          expect(Object.keys(deltaLocks).sort()).toEqual(
            [...allowedNotificationLockKeys].sort(),
          );
          for (const key of allowedNotificationLockKeys) {
            expect(deltaLocks[key]).toBe(`lock-${key}-${token}`);
          }

          const deltaAdmin = delta.admin as Record<string, unknown>;
          expect(Object.keys(deltaAdmin).sort()).toEqual([
            "announcements",
            "program",
            "rooms",
          ]);

          const deltaRooms = deltaAdmin.rooms as Record<string, unknown>;
          expect(Object.keys(deltaRooms).sort()).toEqual(
            [...allowedRoomKeys].sort(),
          );
          for (const key of allowedRoomKeys) {
            expect(deltaRooms[key]).toBe(`room-${key}-${token}`);
          }

          const deltaProgram = deltaAdmin.program as Record<string, unknown>;
          expect(Object.keys(deltaProgram).sort()).toEqual(
            ["features", ...allowedProgramEffectKeys].sort(),
          );
          expect(deltaProgram.features).toEqual({
            on: `on-${token}`,
            off: `off-${token}`,
          });
          for (const key of allowedProgramEffectKeys) {
            expect(deltaProgram[key]).toBe(`program-${key}-${token}`);
          }

          const deltaAnnouncements = deltaAdmin.announcements as Record<
            string,
            unknown
          >;
          expect(Object.keys(deltaAnnouncements)).toEqual(["recipients"]);
          const deltaRecipients = deltaAnnouncements.recipients as Record<
            string,
            unknown
          >;
          expect(Object.keys(deltaRecipients).sort()).toEqual(
            [...allowedRecipientKeys].sort(),
          );
          for (const key of allowedRecipientKeys) {
            expect(deltaRecipients[key]).toBe(`recip-${key}-${token}`);
          }

          for (const ns of strippedAdminNamespaces) {
            expect(Object.hasOwn(delta, ns)).toBe(false);
            expect(Object.hasOwn(signedIn, ns)).toBe(false);
          }
          for (const secretKey of Object.keys(extraAdminSecrets)) {
            expect(Object.hasOwn(deltaAdmin, secretKey)).toBe(false);
            expect(Object.hasOwn(deltaLocks, secretKey)).toBe(false);
            expect(Object.hasOwn(deltaRooms, secretKey)).toBe(false);
            expect(Object.hasOwn(deltaProgram, secretKey)).toBe(false);
            expect(Object.hasOwn(deltaRecipients, secretKey)).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("pickSignedInClientMessages preserves admin.meetings.{exempt, status} verbatim while stripping arbitrary admin-only meeting keys (#1363)", () => {
    const secretMeetingKeyArb = lowerAlphaArb(3, 12).filter(
      (k) => k !== "exempt" && k !== "status",
    );

    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        fc.dictionary(secretMeetingKeyArb, safeIdArb(1, 16), {
          minKeys: 1,
          maxKeys: 6,
          noNullPrototype: true,
        }),
        (token, extraMeetingSecrets) => {
          const status = {
            present: `present-${token}`,
            excusedAbsent: `excused-${token}`,
            unexcusedAbsent: `unexcused-${token}`,
            exempt: `status-exempt-${token}`,
          };
          const catalog: Record<string, unknown> = {
            common: { ok: `ok-${token}` },
            admin: {
              meetings: {
                exempt: `exempt-${token}`,
                status,
                ...extraMeetingSecrets,
              },
            },
          };

          const signedIn = pickSignedInClientMessages(
            catalog as AbstractIntlMessages,
          );
          const meetings = (
            signedIn.admin as Record<string, unknown> | undefined
          )?.meetings as Record<string, unknown> | undefined;

          expect(meetings).toEqual({
            exempt: `exempt-${token}`,
            status,
          });
          for (const secretKey of Object.keys(extraMeetingSecrets)) {
            expect(Object.hasOwn(meetings ?? {}, secretKey)).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});
