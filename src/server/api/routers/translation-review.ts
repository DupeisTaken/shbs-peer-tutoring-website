import {
  deferUntilCommit,
  translationPublicationScope,
} from "~/server/db-scope";
import { accountHistoryIds } from "~/server/account-history";
import { invalidateHomeCache } from "~/server/home/cache";
import { invalidateMessageOverridesCache } from "~/server/i18n/message-overrides-cache";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  createTRPCRouter,
  translationReviewerProcedure,
  adminProcedure,
} from "~/server/api/trpc";
import {
  lockTranslationReviewDecision,
  translationReviewDecisionInput,
} from "~/server/translation-review-preflight";
import {
  captureTranslationReviewAuthority,
  lockTranslationReviewAuthority,
} from "~/server/translation-review-authority";
import {
  visibleTranslationPayload,
  withTranslationWrite,
} from "~/server/translation-destination";
import { translationBusinessInputs } from "~/lib/translation-intent";
import {
  applyHomeContentTranslation,
  applyHomeNewsTranslation,
  applyHomePageTitleTranslation,
  applyHomeSectionTranslation,
} from "~/server/home/translation-apply";
import { applyLocalizationStringWrite } from "~/server/i18n/localization-apply";
import {
  pageTitleReference,
  type TranslationReviewPageTarget,
} from "~/lib/page-title-reference";
import { interfaceMessageBases } from "~/server/i18n/interface-message-validation";
import { isHomeFieldKey, storageLocale } from "~/server/home/content";
import { landingDefault } from "~/server/home/defaults";

export type TranslationReviewComparison = {
  locale: string;
  englishSource: { title?: string | null; value: string | null } | null;
  currentLive: { title?: string | null; value: string | null } | null;
  proposed: { title?: string | null; value: string | null };
  isRichText: boolean;
};

function parseDraftPayload<T>(schema: z.ZodType<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: parsed.error.message,
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/** Approval runs the original validated staff mutation and the decision in the same transaction.
 * The called text-only mutations use transaction-compatible delegates, never nested $transaction. */
export const translationReviewRouter = createTRPCRouter({
  /** Separately scoped pending draft count for the review tab badge. */
  pendingCount: translationReviewerProcedure.query(async ({ ctx }) => {
    const count = await ctx.db.translationDraft.count({
      where: {
        state: "PENDING",
        authorId: ["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role)
          ? undefined
          : { in: await accountHistoryIds(ctx.db, ctx.session.user.id) },
      },
    });
    return { count };
  }),
  list: translationReviewerProcedure
    .input(
      z
        .object({
          page: z.number().int().min(0).max(10_000).default(0),
          state: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
        })
        .default({ page: 0 }),
    )
    .query(async ({ ctx, input }) => {
      const PAGE_SIZE = 30;
      const rows = await ctx.db.translationDraft.findMany({
        where: {
          state: input.state,
          authorId: ["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role)
            ? undefined
            : { in: await accountHistoryIds(ctx.db, ctx.session.user.id) },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: PAGE_SIZE + 1,
        skip: input.page * PAGE_SIZE,
      });
      const hasMore = rows.length > PAGE_SIZE;
      const pageRows = hasMore ? rows.slice(0, PAGE_SIZE) : rows;
      const visibleRows = pageRows.map((row) => ({
        ...row,
        ...visibleTranslationPayload(row.payload),
      }));
      // Resolve only this authorized batch's page targets. These current labels
      // never replace submitted payloads, baselines or captured approval evidence.
      const pageIds = [
        ...new Set(
          visibleRows.flatMap((row) =>
            row.operation === "home.setPageTitle" &&
            typeof row.payload.id === "string"
              ? [row.payload.id]
              : [],
          ),
        ),
      ];
      const pages = pageIds.length
        ? await ctx.db.customPage.findMany({
            where: { id: { in: pageIds } },
            select: { id: true, slug: true, title: true },
          })
        : [];
      const pagesById = new Map(pages.map((page) => [page.id, page]));

      // Batch-fetch live comparison context strictly for this authorized page batch.
      const stringKeys = [
        ...new Set(
          visibleRows.flatMap((row) =>
            row.operation === "localization.setString" &&
            typeof row.payload.key === "string"
              ? [row.payload.key]
              : [],
          ),
        ),
      ];
      const stringLocales = [
        ...new Set(
          visibleRows.flatMap((row) =>
            row.operation === "localization.setString" &&
            typeof row.payload.locale === "string"
              ? [row.payload.locale]
              : [],
          ),
        ),
      ];
      const contentKeys = [
        ...new Set(
          visibleRows.flatMap((row) =>
            row.operation === "home.setContent" &&
            typeof row.payload.key === "string"
              ? [row.payload.key]
              : [],
          ),
        ),
      ];
      const contentLocales = [
        ...new Set(
          visibleRows.flatMap((row) =>
            row.operation === "home.setContent" &&
            typeof row.payload.locale === "string"
              ? [row.payload.locale, "en"]
              : [],
          ),
        ),
      ];
      const newsIds = [
        ...new Set(
          visibleRows.flatMap((row) =>
            row.operation === "home.setNewsTranslation" &&
            typeof row.payload.postId === "string"
              ? [row.payload.postId]
              : [],
          ),
        ),
      ];
      const sectionIds = [
        ...new Set(
          visibleRows.flatMap((row) =>
            row.operation === "home.setSectionTranslation" &&
            typeof row.payload.sectionId === "string"
              ? [row.payload.sectionId]
              : [],
          ),
        ),
      ];

      const [
        stringOverrides,
        homeContents,
        newsTranslations,
        sectionTranslations,
      ] = await Promise.all([
        stringKeys.length && stringLocales.length
          ? ctx.db.messageOverride.findMany({
              where: {
                key: { in: stringKeys },
                locale: { in: [...new Set([...stringLocales, "en"])] },
              },
              select: { locale: true, key: true, value: true },
            })
          : [],
        contentKeys.length
          ? ctx.db.homeContent.findMany({
              where: {
                key: { in: contentKeys },
                locale: { in: contentLocales },
              },
              select: { key: true, locale: true, value: true },
            })
          : [],
        newsIds.length
          ? ctx.db.newsTranslation.findMany({
              where: { postId: { in: newsIds } },
              select: { postId: true, locale: true, title: true, body: true },
            })
          : [],
        sectionIds.length
          ? ctx.db.landingSectionTranslation.findMany({
              where: { sectionId: { in: sectionIds } },
              select: {
                sectionId: true,
                locale: true,
                title: true,
                body: true,
              },
            })
          : [],
      ]);

      const stringOverrideMap = new Map(
        stringOverrides.map((o) => [`${o.locale}:${o.key}`, o.value]),
      );
      const stringBasesCache = new Map<
        string,
        ReturnType<typeof interfaceMessageBases>
      >();
      const basesFor = (loc: string) => {
        let cached = stringBasesCache.get(loc);
        if (!cached) {
          cached = interfaceMessageBases(loc);
          stringBasesCache.set(loc, cached);
        }
        return cached;
      };
      const homeContentMap = new Map(
        homeContents.map((c) => [`${c.locale}:${c.key}`, c.value]),
      );
      const newsMap = new Map(
        newsTranslations.map((n) => [`${n.postId}:${n.locale}`, n]),
      );
      const sectionMap = new Map(
        sectionTranslations.map((s) => [`${s.sectionId}:${s.locale}`, s]),
      );

      const items = visibleRows.map((row) => {
        let pageTarget: TranslationReviewPageTarget | null = null;
        if (
          row.operation === "home.setPageTitle" &&
          typeof row.payload.id === "string"
        ) {
          const page = pagesById.get(row.payload.id);
          pageTarget = {
            id: row.payload.id,
            state: page ? "current" : "missing",
            title: pageTitleReference(page?.title, row.payload.locale),
            address: page ? `/p/${encodeURIComponent(page.slug)}` : null,
          };
        }
        let comparison: TranslationReviewComparison | null = null;
        const loc =
          typeof row.payload.locale === "string" ? row.payload.locale : "en";
        if (
          row.operation === "localization.setString" &&
          typeof row.payload.key === "string"
        ) {
          const key = row.payload.key;
          const bases = basesFor(loc);
          const enVal =
            stringOverrideMap.get(`en:${key}`) ??
            (Object.hasOwn(bases.english, key) ? bases.english[key]! : null);
          const liveVal =
            stringOverrideMap.get(`${loc}:${key}`) ??
            (Object.hasOwn(bases.local, key) ? bases.local[key]! : enVal);
          comparison = {
            locale: loc,
            englishSource: { value: enVal },
            currentLive: { value: liveVal },
            proposed: {
              value:
                typeof row.payload.value === "string" ? row.payload.value : "",
            },
            isRichText: false,
          };
        } else if (
          row.operation === "home.setContent" &&
          typeof row.payload.key === "string"
        ) {
          const key = row.payload.key;
          const enStorage = isHomeFieldKey(key) ? storageLocale(key, "en") : "en";
          const locStorage = isHomeFieldKey(key) ? storageLocale(key, loc) : loc;
          const enDefault = isHomeFieldKey(key) ? landingDefault("en", key) : null;
          const locDefault = isHomeFieldKey(key) ? landingDefault(loc, key) : null;
          const enVal = homeContentMap.get(`${enStorage}:${key}`) ?? enDefault;
          const liveVal =
            homeContentMap.get(`${locStorage}:${key}`) ?? locDefault ?? enVal;
          comparison = {
            locale: loc,
            englishSource: { value: enVal },
            currentLive: { value: liveVal },
            proposed: {
              value:
                typeof row.payload.value === "string" ? row.payload.value : "",
            },
            isRichText: false,
          };
        } else if (
          row.operation === "home.setNewsTranslation" &&
          typeof row.payload.postId === "string"
        ) {
          const enRow = newsMap.get(`${row.payload.postId}:en`);
          const liveRow = newsMap.get(`${row.payload.postId}:${loc}`);
          comparison = {
            locale: loc,
            englishSource: enRow
              ? { title: enRow.title, value: enRow.body }
              : null,
            currentLive: liveRow
              ? { title: liveRow.title, value: liveRow.body }
              : null,
            proposed: {
              title:
                typeof row.payload.title === "string" ? row.payload.title : "",
              value:
                typeof row.payload.body === "string" ? row.payload.body : "",
            },
            isRichText: true,
          };
        } else if (
          row.operation === "home.setSectionTranslation" &&
          typeof row.payload.sectionId === "string"
        ) {
          const enRow = sectionMap.get(`${row.payload.sectionId}:en`);
          const liveRow = sectionMap.get(`${row.payload.sectionId}:${loc}`);
          comparison = {
            locale: loc,
            englishSource: enRow
              ? { title: enRow.title, value: enRow.body }
              : null,
            currentLive: liveRow
              ? { title: liveRow.title, value: liveRow.body }
              : null,
            proposed: {
              title:
                typeof row.payload.title === "string" ? row.payload.title : "",
              value:
                typeof row.payload.body === "string" ? row.payload.body : "",
            },
            isRichText: true,
          };
        } else if (
          row.operation === "home.setPageTitle" &&
          typeof row.payload.id === "string"
        ) {
          const page = pagesById.get(row.payload.id);
          const titles =
            page && page.title && typeof page.title === "object"
              ? (page.title as Record<string, unknown>)
              : null;
          const enVal =
            titles && typeof titles.en === "string" ? titles.en : null;
          const liveVal =
            titles && typeof titles[loc] === "string"
              ? titles[loc]
              : null;
          comparison = {
            locale: loc,
            englishSource: enVal !== null ? { value: enVal } : null,
            currentLive: liveVal !== null ? { value: liveVal } : null,
            proposed: {
              value:
                typeof row.payload.value === "string" ? row.payload.value : "",
            },
            isRichText: false,
          };
        }
        return { ...row, pageTarget, comparison };
      });
      return { items, hasMore };
    }),
  decide: adminProcedure
    .input(translationReviewDecisionInput)
    .mutation(async ({ ctx, input }) => {
      const authority = captureTranslationReviewAuthority(ctx.session);
      const { result, messageLocale, homeInvalidated } =
        await withTranslationWrite(ctx.db, async (tx) => {
          const reviewer = await lockTranslationReviewAuthority(
            tx,
            authority,
            "DECIDE",
            input,
          );
          const draft = await lockTranslationReviewDecision(tx, input);
          if (input.approve && draft.authorId === reviewer.id) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "You cannot approve your own translation draft. Another reviewer must approve it.",
            });
          }
          let published: {
            messageLocale: string | null;
            homeInvalidated: boolean;
          } = {
            messageLocale: null,
            homeInvalidated: false,
          };
          if (input.approve) {
            const publicationSession = {
              ...ctx.session,
              role: reviewer.role,
              user: {
                ...ctx.session.user,
                name: reviewer.name ?? ctx.session.user.name,
              },
            };
            published = await translationPublicationScope.run(
              { reviewerId: ctx.session.user.id, operation: draft.operation },
              async (): Promise<{
                messageLocale: string | null;
                homeInvalidated: boolean;
              }> => {
                switch (draft.operation) {
                  case "localization.setString": {
                    const parsed = parseDraftPayload(
                      translationBusinessInputs["localization.setString"],
                      draft.payload,
                    );
                    await applyLocalizationStringWrite({
                      db: tx,
                      session: publicationSession,
                      input: parsed,
                    });
                    return {
                      messageLocale: parsed.locale,
                      homeInvalidated: false,
                    };
                  }
                  case "home.setContent":
                    await applyHomeContentTranslation({
                      db: tx,
                      session: publicationSession,
                      input: parseDraftPayload(
                        translationBusinessInputs["home.setContent"],
                        draft.payload,
                      ),
                    });
                    return { messageLocale: null, homeInvalidated: true };
                  case "home.setNewsTranslation":
                    await applyHomeNewsTranslation({
                      db: tx,
                      session: publicationSession,
                      input: parseDraftPayload(
                        translationBusinessInputs["home.setNewsTranslation"],
                        draft.payload,
                      ),
                    });
                    return { messageLocale: null, homeInvalidated: true };
                  case "home.setSectionTranslation":
                    await applyHomeSectionTranslation({
                      db: tx,
                      session: publicationSession,
                      input: parseDraftPayload(
                        translationBusinessInputs["home.setSectionTranslation"],
                        draft.payload,
                      ),
                    });
                    return { messageLocale: null, homeInvalidated: true };
                  case "home.setPageTitle":
                    await applyHomePageTitleTranslation({
                      db: tx,
                      session: publicationSession,
                      input: parseDraftPayload(
                        translationBusinessInputs["home.setPageTitle"],
                        draft.payload,
                      ),
                    });
                    return { messageLocale: null, homeInvalidated: true };
                  default:
                    throw new TRPCError({
                      code: "BAD_REQUEST",
                      message: "Unknown draft type.",
                    });
                }
              },
            );
          }
          await tx.translationDraft.update({
            where: { id: input.id },
            data: {
              state: input.approve ? "APPROVED" : "REJECTED",
              reviewedById: ctx.session.user.id,
            },
          });
          await tx.auditLog.create({
            data: {
              userId: ctx.session.user.id,
              entity: "TranslationDraft",
              entityId: input.id,
              action: input.approve
                ? "Published translation draft"
                : "Rejected translation draft",
              details: draft.payload!,
            },
          });
          return {
            result: { ok: true as const },
            messageLocale: published.messageLocale,
            homeInvalidated: published.homeInvalidated,
          };
        });
      if (messageLocale !== null || homeInvalidated) {
        const invalidate = () => {
          if (messageLocale !== null) {
            invalidateMessageOverridesCache(messageLocale);
          }
          if (homeInvalidated) {
            invalidateHomeCache();
          }
        };
        if (
          !deferUntilCommit(async () => {
            invalidate();
          })
        ) {
          invalidate();
        }
      }
      return result;
    }),
});
