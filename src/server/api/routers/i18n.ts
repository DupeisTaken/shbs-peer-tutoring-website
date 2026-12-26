import type { Prisma } from "../../../../generated/prisma";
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
import { invalidateHomeCache } from "~/server/home/cache";
import {
  invalidateLanguagesCache,
  listLanguages,
  listManagedLanguages,
  mergeLanguages,
} from "~/server/i18n/languages";
import { invalidateMessageOverridesCache } from "~/server/i18n/message-overrides-cache";
import { POLICY_SLUGS, lockPolicy } from "~/server/policy-acceptance";
import { translationAccess } from "~/lib/translation-access";
import { lockEntity } from "~/server/transactions";

function schedulePostCommit(effect: () => void): void {
  if (
    !deferUntilCommit(async () => {
      effect();
    })
  ) {
    effect();
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stripLocaleFromRecord(
  value: unknown,
  locale: string,
): { value: Record<string, unknown>; changed: boolean } | null {
  if (!isPlainRecord(value)) return null;
  if (!Object.hasOwn(value, locale)) return { value, changed: false };
  return {
    value: Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== locale),
    ),
    changed: true,
  };
}

function stripLocaleFromBlock(
  block: unknown,
  locale: string,
): { block: unknown; changed: boolean } {
  if (!isPlainRecord(block)) return { block, changed: false };
  if (block.type === "RICH_TEXT") {
    const next = stripLocaleFromRecord(block.text, locale);
    if (!next?.changed) return { block, changed: false };
    return { block: { ...block, text: next.value }, changed: true };
  }
  if (block.type === "IMAGE") {
    const next = stripLocaleFromRecord(block.caption, locale);
    if (!next?.changed) return { block, changed: false };
    return { block: { ...block, caption: next.value }, changed: true };
  }
  if (block.type === "BUTTONS" && Array.isArray(block.buttons)) {
    let changed = false;
    const buttons = block.buttons.map((button: unknown) => {
      if (!isPlainRecord(button)) return button;
      const next = stripLocaleFromRecord(button.label, locale);
      if (!next?.changed) return button;
      changed = true;
      return { ...button, label: next.value };
    });
    return changed
      ? { block: { ...block, buttons }, changed: true }
      : { block, changed: false };
  }
  if (block.type === "COLUMNS" && Array.isArray(block.columns)) {
    let changed = false;
    const columns = block.columns.map((column: unknown) => {
      if (!Array.isArray(column)) return column;
      return column.map((leaf: unknown) => {
        const next = stripLocaleFromBlock(leaf, locale);
        if (next.changed) changed = true;
        return next.block;
      });
    });
    return changed
      ? { block: { ...block, columns }, changed: true }
      : { block, changed: false };
  }
  return { block, changed: false };
}

function stripLocaleFromPageLayoutBlocks(
  blocks: unknown,
  locale: string,
): { blocks: Prisma.InputJsonValue; changed: boolean } {
  if (!Array.isArray(blocks)) {
    return { blocks: blocks as Prisma.InputJsonValue, changed: false };
  }
  let changed = false;
  const nextBlocks = blocks.map((block: unknown) => {
    const next = stripLocaleFromBlock(block, locale);
    if (next.changed) changed = true;
    return next.block;
  });
  return {
    blocks: nextBlocks as Prisma.InputJsonValue,
    changed,
  };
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
      await withTranslationWrite(
        ctx.db,
        async (tx) => {
          // Canonical lock order: username-namespace -> translation:destinations
          // -> User FOR SHARE -> i18n:languages.
          if (isLocale(input.code)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "That is already a built-in language.",
            });
          }
          await lockEntity(tx, "i18n:languages");
          const storedRows = await tx.language.findMany({
            orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
          });
          if (storedRows.some((row) => row.code === input.code)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "That language already exists.",
            });
          }
          const mergedCount = mergeLanguages(storedRows, {
            includeDisabled: true,
          }).length;
          if (mergedCount >= 50) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Maximum of 50 languages reached.",
            });
          }
          const maxSortOrder = storedRows.reduce<number | null>(
            (acc, row) =>
              acc === null || row.sortOrder > acc ? row.sortOrder : acc,
            null,
          );
          await tx.language.create({
            data: {
              code: input.code,
              label: input.label,
              sortOrder: (maxSortOrder ?? 100) + 1,
              builtIn: false,
              enabled: false,
            },
          });
        },
        {
          id: ctx.session.user.id,
          allowedRoles: [],
          allowTranslator: true,
        },
      );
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
      await withTranslationWrite(
        ctx.db,
        async (tx) => {
          if (input.code === DEFAULT_LOCALE && !input.enabled) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "English is the required fallback and can't be hidden.",
            });
          }
          if (input.enabled && !isValidIntlLocale(input.code)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "This language code is not a valid locale and can't be enabled.",
            });
          }
          // Canonical lock order: username-namespace -> translation:destinations
          // -> User FOR SHARE -> i18n:languages.
          await lockEntity(tx, "i18n:languages");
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
        },
        { id: ctx.session.user.id, allowedRoles: ["HEAD", "ADMIN"] },
      );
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
      // Only reorder existing Language rows and valid built-in locales; never upsert arbitrary codes.
      await withTranslationWrite(
        ctx.db,
        async (tx) => {
          if (new Set(input.codes).size !== input.codes.length) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Duplicate language code.",
            });
          }
          // Canonical lock order: username-namespace -> translation:destinations
          // -> User FOR SHARE -> i18n:languages.
          await lockEntity(tx, "i18n:languages");
          if (input.expectedCodes !== undefined) {
            const storedRows = await tx.language.findMany({
              orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
            });
            const currentCodes = mergeLanguages(storedRows, {
              includeDisabled: true,
            }).map((row) => row.code);
            if (
              JSON.stringify(currentCodes) !==
              JSON.stringify(input.expectedCodes)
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
        },
        { id: ctx.session.user.id, allowedRoles: ["HEAD", "ADMIN"] },
      );
      schedulePostCommit(invalidateLanguagesCache);
      return { ok: true };
    }),

  deleteLanguage: adminProcedure
    .input(z.object({ code: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const result = await withTranslationWrite(
        ctx.db,
        async (tx, liveActor) => {
          if (
            isLocale(input.code) ||
            isLocale(input.code.trim().toLowerCase())
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Built-in languages can't be removed.",
            });
          }
          // Canonical lock order: username-namespace -> translation:destinations
          // -> User FOR SHARE -> i18n:languages -> policy:tutee-policy -> policy:tutor-policy.
          await lockEntity(tx, "i18n:languages");
          for (const slug of POLICY_SLUGS) {
            await lockPolicy(tx, slug);
          }
          await tx.messageOverride.deleteMany({
            where: { locale: input.code },
          });
          await tx.homeContent.deleteMany({
            where: { locale: input.code },
          });
          await tx.newsTranslation.deleteMany({
            where: { locale: input.code },
          });
          await tx.landingSectionTranslation.deleteMany({
            where: { locale: input.code },
          });
          const pages = await tx.customPage.findMany({
            select: { id: true, title: true },
          });
          for (const page of pages) {
            const nextTitle = stripLocaleFromRecord(page.title, input.code);
            if (nextTitle?.changed) {
              await tx.customPage.update({
                where: { id: page.id },
                data: { title: nextTitle.value as Prisma.InputJsonValue },
              });
            }
          }
          const layouts = await tx.pageLayout.findMany({
            select: { ownerKey: true, blocks: true },
          });
          for (const layout of layouts) {
            const nextLayout = stripLocaleFromPageLayoutBlocks(
              layout.blocks,
              input.code,
            );
            if (nextLayout.changed) {
              await tx.pageLayout.update({
                where: { ownerKey: layout.ownerKey },
                data: { blocks: nextLayout.blocks },
              });
            }
          }
          const policyDocs = await tx.policyDocument.findMany({
            where: { locale: input.code },
            select: {
              slug: true,
              locale: true,
              title: true,
              body: true,
              version: true,
            },
            orderBy: { slug: "asc" },
          });
          if (policyDocs.length > 0) {
            const archivedByName =
              liveActor?.name ??
              liveActor?.username ??
              ctx.session.user.name ??
              null;
            await tx.policyArchive.createMany({
              data: policyDocs.map((doc) => ({
                slug: doc.slug,
                locale: doc.locale,
                title: doc.title,
                body: doc.body,
                version: doc.version,
                archivedByName,
              })),
            });
            await tx.policyDocument.deleteMany({
              where: { locale: input.code },
            });
          }
          await tx.language.deleteMany({
            where: { code: input.code, builtIn: false },
          });
          return { ok: true };
        },
        { id: ctx.session.user.id, allowedRoles: ["HEAD", "ADMIN"] },
      );
      schedulePostCommit(() => {
        invalidateLanguagesCache();
        invalidateMessageOverridesCache(input.code);
        invalidateHomeCache();
      });
      return result;
    }),
});
