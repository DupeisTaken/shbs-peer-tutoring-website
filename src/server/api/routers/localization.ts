import { interfaceMessageBases } from "~/server/i18n/interface-message-validation";
import { applyLocalizationStringWrite } from "~/server/i18n/localization-apply";
import * as messageOverridesCache from "~/server/i18n/message-overrides-cache";
import {
  MAX_TRANSLATION_LOCALE_LENGTH,
  translationSetterInputs,
} from "~/lib/translation-intent";
import { z } from "zod";

import { createTRPCRouter, translatorProcedure } from "~/server/api/trpc";
import { db as rootDb } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import { LOCALES } from "~/i18n/config";
import { listManagedLanguages } from "~/server/i18n/languages";
import type { DomainDb } from "~/server/transactions";

const pendingStringDraftPayload = z.object({
  locale: z.string(),
  key: z.string(),
  value: z.string(),
});

/**
 * Overlay a translator's pending `localization.setString` drafts onto the live override map.
 * Blank or base-matching draft values clear the effective override (matching `setString` publish
 * semantics) so Reset drafts display `base` instead of an empty string.
 */
export function overlayPendingStringDrafts(
  overrideMap: Map<string, string>,
  drafts: readonly { payload: unknown }[],
  locale: string,
  enFlat: Readonly<Record<string, string>>,
  localeFlat: Readonly<Record<string, string>>,
): void {
  for (const draft of drafts) {
    const data = pendingStringDraftPayload.safeParse(draft.payload);
    if (!data.success || data.data.locale !== locale) continue;
    const { key, value } = data.data;
    const base =
      (Object.hasOwn(localeFlat, key) ? localeFlat[key] : undefined) ??
      (Object.hasOwn(enFlat, key) ? enFlat[key] : undefined) ??
      "";
    if (!value.trim() || value === base) {
      overrideMap.delete(key);
    } else {
      overrideMap.set(key, value);
    }
  }
}

const isBuiltin = (code: string) =>
  (LOCALES as readonly string[]).includes(code);

export type InterfaceStringSource = "override" | "bundled" | "untranslated";

/**
 * Classifies an interface string's provenance for the given resolved `locale`.
 * Custom (non-built-in) languages have no bundled catalog — `interfaceMessageBases()`
 * falls back to English as `local` for display — so keys without an active override
 * are always `"untranslated"`.
 */
export function classifyInterfaceStringSource(
  locale: string,
  key: string,
  localeFlat: Readonly<Record<string, string>>,
  override: string | null,
): InterfaceStringSource {
  if (override !== null) return "override";
  const hasBundled = isBuiltin(locale) && Object.hasOwn(localeFlat, key);
  return hasBundled ? "bundled" : "untranslated";
}

/** Resolve target + reference locales, querying managed languages at most once if any is custom. */
async function resolveTargetAndRefLocales(
  rawLocale: string,
  rawRefs?: readonly string[],
): Promise<{ locale: string; refCodes: string[] }> {
  const needsCustomLookup =
    !isBuiltin(rawLocale) || (rawRefs ?? []).some((code) => !isBuiltin(code));
  const managedCodes = needsCustomLookup
    ? new Set((await listManagedLanguages()).map((l) => l.code))
    : null;
  const resolveOne = (code: string) =>
    isBuiltin(code) || Boolean(managedCodes?.has(code)) ? code : "en";
  const locale = resolveOne(rawLocale);
  const refCodes: string[] = [];
  for (const raw of rawRefs ?? []) {
    const rl = resolveOne(raw);
    if (rl !== locale && rl !== "en" && !refCodes.includes(rl)) {
      refCodes.push(rl);
    }
  }
  return { locale, refCodes };
}

/**
 * Read live DB `MessageOverride` rows for one locale, reusing the shared TTL cache
 * when reading from the root Prisma client outside a transaction.
 */
async function loadMessageOverrides(db: DomainDb, locale: string) {
  const loader = () =>
    db.messageOverride.findMany({
      where: { locale },
      select: { key: true, value: true },
    });
  if (
    db === rootDb &&
    !databaseScope.getStore() &&
    "readCachedMessageOverrides" in messageOverridesCache &&
    typeof messageOverridesCache.readCachedMessageOverrides === "function"
  ) {
    return messageOverridesCache.readCachedMessageOverrides(locale, loader);
  }
  return loader();
}

const localizationLocaleQueryInput = z.object({
  locale: z.string().max(MAX_TRANSLATION_LOCALE_LENGTH),
  refLocales: z
    .array(z.string().max(MAX_TRANSLATION_LOCALE_LENGTH))
    .max(20)
    .optional(),
});

/**
 * In-app UI translation editor. Reads/writes `MessageOverride` rows that the i18n request config
 * deep-merges over the bundled JSON (so edits go live without a redeploy). Gated by
 * `translatorProcedure` — admins/coordinators or any user an admin flagged `canTranslate`.
 */
export const localizationRouter = createTRPCRouter({
  /**
   * Every English key with the bundled value for `locale` (English fallback) and any override.
   * `refLocales` adds the current value of one or more other languages as a translation reference
   * (English is always shown, so it and the target locale are excluded from the references).
   */
  strings: translatorProcedure
    .input(localizationLocaleQueryInput)
    .query(async ({ ctx, input }) => {
      const { locale, refCodes } = await resolveTargetAndRefLocales(
        input.locale,
        input.refLocales,
      );
      const {
        english: enFlat,
        local: localeFlat,
        sortedKeys,
      } = interfaceMessageBases(locale);
      const isAdminTier = ["HEAD", "ADMIN"].includes(ctx.session.role);

      const [overrides, drafts, refData] = await Promise.all([
        loadMessageOverrides(ctx.db, locale),
        isAdminTier
          ? Promise.resolve(null)
          : ctx.db.translationDraft.findMany({
              where: {
                authorId: ctx.session.user.id,
                state: "PENDING",
                operation: "localization.setString",
              },
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            }),
        Promise.all(
          refCodes.map(async (rl) => {
            const flat = interfaceMessageBases(rl).local;
            const ovr = await loadMessageOverrides(ctx.db, rl);
            return {
              locale: rl,
              flat,
              map: new Map(ovr.map((o) => [o.key, o.value])),
            };
          }),
        ),
      ]);

      const overrideMap = new Map(overrides.map((o) => [o.key, o.value]));
      if (drafts) {
        overlayPendingStringDrafts(
          overrideMap,
          drafts,
          locale,
          enFlat,
          localeFlat,
        );
      }

      return sortedKeys.map((key) => {
        const override = overrideMap.get(key) ?? null;
        return {
          key,
          en: enFlat[key]!,
          base: localeFlat[key] ?? enFlat[key]!,
          override,
          source: classifyInterfaceStringSource(
            locale,
            key,
            localeFlat,
            override,
          ),
          refs: refData.map((r) => ({
            locale: r.locale,
            value: r.map.get(key) ?? r.flat[key] ?? enFlat[key]!,
          })),
        };
      });
    }),

  /**
   * Static deployment-time base catalogs for the translation editor (immutable until redeploy).
   * Split from `overrides` so clients cache base catalogs once (`staleTime: Infinity`) and
   * transfer only tiny dynamic DB overrides + pending drafts on every edit/blur/save.
   */
  baseCatalog: translatorProcedure
    .input(localizationLocaleQueryInput)
    .query(async ({ input }) => {
      const { locale, refCodes } = await resolveTargetAndRefLocales(
        input.locale,
        input.refLocales,
      );
      const { english: enFlat, local: localeFlat } =
        interfaceMessageBases(locale);
      const catalogs: Record<string, Readonly<Record<string, string>>> = {
        en: enFlat,
      };
      if (locale !== "en" && isBuiltin(locale)) {
        catalogs[locale] = localeFlat;
      }
      for (const rl of refCodes) {
        if (isBuiltin(rl)) {
          catalogs[rl] = interfaceMessageBases(rl).local;
        }
      }
      return {
        locale,
        refLocales: refCodes,
        catalogs,
      };
    }),

  /**
   * Dynamic DB `MessageOverride` rows (plus the caller's own `PENDING` `TranslationDraft`
   * rows for non-Admin/Head translators) for `locale` and any selected `refLocales`.
   */
  overrides: translatorProcedure
    .input(localizationLocaleQueryInput)
    .query(async ({ ctx, input }) => {
      const { locale, refCodes } = await resolveTargetAndRefLocales(
        input.locale,
        input.refLocales,
      );
      const { english: enFlat, local: localeFlat } =
        interfaceMessageBases(locale);
      const isAdminTier = ["HEAD", "ADMIN"].includes(ctx.session.role);
      const refOverrides: Record<string, Record<string, string>> = {};

      const [rows, drafts] = await Promise.all([
        loadMessageOverrides(ctx.db, locale),
        isAdminTier
          ? Promise.resolve(null)
          : ctx.db.translationDraft.findMany({
              where: {
                authorId: ctx.session.user.id,
                state: "PENDING",
                operation: "localization.setString",
              },
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            }),
        Promise.all(
          refCodes.map(async (rl) => {
            const ovr = await loadMessageOverrides(ctx.db, rl);
            refOverrides[rl] = Object.fromEntries(
              ovr.map((o) => [o.key, o.value]),
            );
          }),
        ),
      ]);

      const overrideMap = new Map(rows.map((o) => [o.key, o.value]));
      if (drafts) {
        overlayPendingStringDrafts(
          overrideMap,
          drafts,
          locale,
          enFlat,
          localeFlat,
        );
      }

      return {
        locale,
        overrides: Object.fromEntries(overrideMap),
        refLocales: refCodes,
        refOverrides,
      };
    }),

  /** Set (or, when blank / equal to the bundled value, clear) the override for one key. */
  setString: translatorProcedure
    .input(translationSetterInputs["localization.setString"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return applyLocalizationStringWrite({
        db: ctx.db,
        session: ctx.session,
        input,
        intent,
      });
    }),
});
