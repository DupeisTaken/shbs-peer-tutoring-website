import { requireTranslationLocale } from "~/server/translation-destination";
import { proposeTranslation } from "~/server/translation-drafts";
import {
  interfaceMessageBases,
  validateInterfaceMessage,
} from "~/server/i18n/interface-message-validation";
import {
  MAX_TRANSLATION_LOCALE_LENGTH,
  translationSetterInputs,
} from "~/lib/translation-intent";
import { dispatchTranslationWrite } from "~/server/translation-intents";
import { z } from "zod";

import { createTRPCRouter, translatorProcedure } from "~/server/api/trpc";
import { LOCALES } from "~/i18n/config";
import { deferUntilCommit, translationPublicationScope } from "~/server/db-scope";
import { listManagedLanguages } from "~/server/i18n/languages";
import { invalidateMessageOverridesCache } from "~/server/i18n/message-overrides-cache";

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

/** Resolve to a known language (built-in or translator-added); unknown codes fall back to English. */
async function resolveLocale(locale: string): Promise<string> {
  if (isBuiltin(locale)) return locale;
  const langs = await listManagedLanguages();
  return langs.some((l) => l.code === locale) ? locale : "en";
}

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
    .input(
      z.object({
        locale: z.string().max(MAX_TRANSLATION_LOCALE_LENGTH),
        refLocales: z
          .array(z.string().max(MAX_TRANSLATION_LOCALE_LENGTH))
          .max(20)
          .optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const locale = await resolveLocale(input.locale);
      const { english: enFlat, local: localeFlat } =
        interfaceMessageBases(locale);
      const overrides = await ctx.db.messageOverride.findMany({
        where: { locale },
        select: { key: true, value: true },
      });
      const overrideMap = new Map(overrides.map((o) => [o.key, o.value]));
      if (!["HEAD", "ADMIN"].includes(ctx.session.role)) {
        const drafts = await ctx.db.translationDraft.findMany({
          where: {
            authorId: ctx.session.user.id,
            state: "PENDING",
            operation: "localization.setString",
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
        overlayPendingStringDrafts(
          overrideMap,
          drafts,
          locale,
          enFlat,
          localeFlat,
        );
      }

      // Resolve the requested reference languages (dedup; drop the target + English).
      const refCodes: string[] = [];
      for (const raw of input.refLocales ?? []) {
        const rl = await resolveLocale(raw);
        if (rl !== locale && rl !== "en" && !refCodes.includes(rl))
          refCodes.push(rl);
      }
      const refData = await Promise.all(
        refCodes.map(async (rl) => {
          const flat = interfaceMessageBases(rl).local;
          const ovr = await ctx.db.messageOverride.findMany({
            where: { locale: rl },
            select: { key: true, value: true },
          });
          return {
            locale: rl,
            flat,
            map: new Map(ovr.map((o) => [o.key, o.value])),
          };
        }),
      );

      return Object.keys(enFlat)
        .sort()
        .map((key) => {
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
    .input(
      z.object({
        locale: z.string(),
        refLocales: z.array(z.string()).max(20).optional(),
      }),
    )
    .query(async ({ input }) => {
      const locale = await resolveLocale(input.locale);
      const { english: enFlat, local: localeFlat } =
        interfaceMessageBases(locale);
      const refCodes: string[] = [];
      for (const raw of input.refLocales ?? []) {
        const rl = await resolveLocale(raw);
        if (rl !== locale && rl !== "en" && !refCodes.includes(rl)) {
          refCodes.push(rl);
        }
      }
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
    .input(
      z.object({
        locale: z.string(),
        refLocales: z.array(z.string()).max(20).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const locale = await resolveLocale(input.locale);
      const { english: enFlat, local: localeFlat } =
        interfaceMessageBases(locale);
      const rows = await ctx.db.messageOverride.findMany({
        where: { locale },
        select: { key: true, value: true },
      });
      const overrideMap = new Map(rows.map((o) => [o.key, o.value]));
      if (!["HEAD", "ADMIN"].includes(ctx.session.role)) {
        const drafts = await ctx.db.translationDraft.findMany({
          where: {
            authorId: ctx.session.user.id,
            state: "PENDING",
            operation: "localization.setString",
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
        overlayPendingStringDrafts(
          overrideMap,
          drafts,
          locale,
          enFlat,
          localeFlat,
        );
      }

      const refCodes: string[] = [];
      for (const raw of input.refLocales ?? []) {
        const rl = await resolveLocale(raw);
        if (rl !== locale && rl !== "en" && !refCodes.includes(rl)) {
          refCodes.push(rl);
        }
      }
      const refOverrides: Record<string, Record<string, string>> = {};
      await Promise.all(
        refCodes.map(async (rl) => {
          const ovr = await ctx.db.messageOverride.findMany({
            where: { locale: rl },
            select: { key: true, value: true },
          });
          refOverrides[rl] = Object.fromEntries(
            ovr.map((o) => [o.key, o.value]),
          );
        }),
      );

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
    .mutation(async ({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      const published: { locale: string | null } = { locale: null };
      const result = await dispatchTranslationWrite({
        db: ctx.db,
        session: ctx.session,
        operation: "localization.setString",
        intent,
        business: input,
        work: async (tx, actorSession) => {
          // Keep locale lookup on the lock-holding connection. A display helper's
          // error fallback must never redirect a failed custom-language save to English.
          const locale = await requireTranslationLocale(tx, input.locale);
          const value = input.value;
          const { base } = validateInterfaceMessage(locale, input.key, value);
          const draftId = await proposeTranslation(
            tx,
            actorSession,
            "localization.setString",
            { ...input, locale },
          );
          if (draftId) return { result: { ok: true, cleared: false }, draftId };
          if (!value.trim() || value === base) {
            await tx.messageOverride.deleteMany({
              where: { locale, key: input.key },
            });
            published.locale = locale;
            return { result: { ok: true, cleared: true } };
          }
          await tx.messageOverride.upsert({
            where: { locale_key: { locale, key: input.key } },
            update: { value, updatedByName: actorSession.user.name },
            create: {
              locale,
              key: input.key,
              value,
              updatedByName: actorSession.user.name,
            },
          });
          published.locale = locale;
          return { result: { ok: true, cleared: false } };
        },
      });
      if (published.locale !== null && !translationPublicationScope.getStore()) {
        const locale = published.locale;
        if (
          !deferUntilCommit(async () => {
            invalidateMessageOverridesCache(locale);
          })
        ) {
          invalidateMessageOverridesCache(locale);
        }
      }
      return result;
    }),
});
