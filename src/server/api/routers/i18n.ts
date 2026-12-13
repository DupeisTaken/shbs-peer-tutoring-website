import { withTranslationWrite } from "~/server/translation-destination";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import {
  adminProcedure,
  createTRPCRouter,
  publicProcedure,
  protectedProcedure,
  translatorProcedure,
} from "~/server/api/trpc";
import {
  CUSTOM_LOCALE_CODE_PATTERN,
  DEFAULT_LOCALE,
  isDefaultEnabledLocale,
  isLocale,
  isValidIntlLocale,
  LOCALE_LABELS,
} from "~/i18n/config";
import { deferUntilCommit } from "~/server/db-scope";
import {
  invalidateLanguagesCache,
  listLanguages,
  listManagedLanguages,
  mergeLanguages,
} from "~/server/i18n/languages";
import { invalidateMessageOverridesCache } from "~/server/i18n/message-overrides-cache";
import { translationAccess } from "~/lib/translation-access";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { inTransaction, lockEntity } from "~/server/transactions";

function schedulePostCommit(effect: () => void): void {
  if (
    !deferUntilCommit(async () => {
      effect();
    })
  ) {
    effect();
  }
}

/** Catalog reads serve both translators and administrators; text editing stays separately gated. */
const languageCatalogProcedure = protectedProcedure.use(
  async ({ ctx, next }) => {
    const account = await ctx.db.user.findUniqueOrThrow({
      where: { id: ctx.session.user.id },
      select: { role: true, canTranslate: true },
    });
    const access = translationAccess(account);
    if (!access.enter)
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Language management or translation access required.",
      });
    return next();
  },
);

/**
 * UI languages. `languages` is public (the language picker is everywhere). Translators can add a
 * new language (its strings come from MessageOverride rows, English fallback); admins reorder and
 * remove added languages. Built-in locales (the bundled set in src/i18n/config.ts: en, zh, es,
 * ja, ko, el, de, fr) can be reordered but not removed.
 */
export const i18nRouter = createTRPCRouter({
  languages: publicProcedure.query(() => listLanguages()),

  /** Translators and management can inspect the catalog without granting text-editing access. */
  managedLanguages: languageCatalogProcedure.query(() =>
    listManagedLanguages(),
  ),

  /** Coordinators may propose catalog changes; direct application remains Admin/Head. */
  canManageLanguages: languageCatalogProcedure.query(({ ctx }) =>
    ["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role),
  ),

  addLanguage: translatorProcedure
    .input(
      z.object({
        code: z
          .string()
          .trim()
          .regex(
            CUSTOM_LOCALE_CODE_PATTERN,
            "Use a code like “fr” or “pt-BR”.",
          )
          .refine(
            (s) => isValidIntlLocale(s.toLowerCase()),
            "Use a code like “fr” or “pt-BR”.",
          )
          .transform((s) => s.toLowerCase()),
        label: z.string().trim().min(1).max(40),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (isLocale(input.code)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That is already a built-in language.",
        });
      }
      const existing = await ctx.db.language.findUnique({
        where: { code: input.code },
      });
      if (existing) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "That language already exists.",
        });
      }
      const max = await ctx.db.language.aggregate({
        _max: { sortOrder: true },
      });
      await ctx.db.language.create({
        data: {
          code: input.code,
          label: input.label,
          sortOrder: (max._max.sortOrder ?? 100) + 1,
          builtIn: false,
          enabled: false,
        },
      });
      schedulePostCommit(invalidateLanguagesCache);
      return { ok: true };
    }),

  setLanguageEnabled: adminProcedure
    .input(
      z.object({
        code: z.string(),
        enabled: z.boolean(),
        expectedEnabled: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.code === DEFAULT_LOCALE && !input.enabled) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "English is the required fallback and can't be hidden.",
        });
      }
      if (input.enabled && !isValidIntlLocale(input.code)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This language code is not a valid locale and can't be enabled.",
        });
      }

      await inTransaction(ctx.db, async (tx) => {
        if (typeof tx.$executeRaw === "function") {
          await lockUsernameNamespace(tx);
          await lockEntity(tx, "translation:destinations");
          await lockEntity(tx, "i18n:languages");
        }
        const existing = await tx.language.findUnique({
          where: { code: input.code },
        });
        if (!existing && !isLocale(input.code)) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Language not found.",
          });
        }
        if (input.expectedEnabled !== undefined) {
          const currentEnabled =
            existing?.enabled ?? isDefaultEnabledLocale(input.code);
          if (currentEnabled !== input.expectedEnabled) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Language visibility changed. Reload and try again.",
            });
          }
        }

        await tx.language.upsert({
          where: { code: input.code },
          update: { enabled: input.enabled },
          create: {
            code: input.code,
            label: isLocale(input.code)
              ? (LOCALE_LABELS[input.code] ?? input.code)
              : input.code,
            sortOrder: 1000,
            builtIn: isLocale(input.code),
            enabled: input.enabled,
          },
        });
      });
      schedulePostCommit(invalidateLanguagesCache);
      return { ok: true };
    }),

  reorderLanguages: adminProcedure
    .input(
      z.object({
        codes: z.array(z.string()).min(1).max(50),
        expectedCodes: z.array(z.string()).max(50).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (new Set(input.codes).size !== input.codes.length) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Duplicate language code.",
        });
      }
      // Only reorder existing Language rows and valid built-in locales; never upsert arbitrary codes.
      await inTransaction(ctx.db, async (tx) => {
        if (typeof tx.$executeRaw === "function") {
          await lockUsernameNamespace(tx);
          await lockEntity(tx, "translation:destinations");
          await lockEntity(tx, "i18n:languages");
        }
        if (input.expectedCodes !== undefined) {
          const storedRows = await tx.language.findMany({
            orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
          });
          const currentCodes = mergeLanguages(storedRows, {
            includeDisabled: true,
          }).map((row) => row.code);
          if (
            JSON.stringify(currentCodes) !== JSON.stringify(input.expectedCodes)
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Languages changed. Reload before reordering.",
            });
          }
          if (
            input.codes.length !== currentCodes.length ||
            new Set(input.codes).size !== currentCodes.length ||
            currentCodes.some((code) => !input.codes.includes(code))
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Languages changed. Reload before reordering.",
            });
          }
        }
        const existing = await tx.language.findMany({
          where: { code: { in: input.codes } },
          select: { code: true },
        });
        const existingCodes = new Set(existing.map((row) => row.code));
        const unknown = input.codes.filter(
          (code) => !isLocale(code) && !existingCodes.has(code),
        );
        if (unknown.length > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Unknown language code.",
          });
        }
        for (let i = 0; i < input.codes.length; i++) {
          const code = input.codes[i]!;
          if (existingCodes.has(code)) {
            await tx.language.update({
              where: { code },
              data: { sortOrder: i },
            });
          } else if (isLocale(code)) {
            await tx.language.upsert({
              where: { code },
              update: { sortOrder: i },
              create: {
                code,
                label: LOCALE_LABELS[code] ?? code,
                sortOrder: i,
                builtIn: true,
                enabled: isDefaultEnabledLocale(code),
              },
            });
          }
        }
      });
      schedulePostCommit(invalidateLanguagesCache);
      return { ok: true };
    }),

  deleteLanguage: adminProcedure
    .input(z.object({ code: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const result = await withTranslationWrite(ctx.db, async (tx) => {
        if (isLocale(input.code)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Built-in languages can't be removed.",
          });
        }
        await tx.messageOverride.deleteMany({
          where: { locale: input.code },
        });
        await tx.language.deleteMany({
          where: { code: input.code, builtIn: false },
        });
        return { ok: true };
      });
      schedulePostCommit(() => {
        invalidateLanguagesCache();
        invalidateMessageOverridesCache(input.code);
      });
      return result;
    }),
});
