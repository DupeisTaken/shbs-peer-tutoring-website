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
import { homeRouter } from "./home";
import { localizationRouter } from "./localization";
import type { PrismaClient } from "../../../../generated/prisma";
import {
  pageTitleReference,
  type TranslationReviewPageTarget,
} from "~/lib/page-title-reference";

/** Approval runs the original validated staff mutation and the decision in the same transaction.
 * The called text-only mutations use transaction-compatible delegates, never nested $transaction. */
export const translationReviewRouter = createTRPCRouter({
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
        return { ...row, pageTarget };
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
            const context = {
              ...ctx,
              db: tx as PrismaClient,
              session: { ...ctx.session, role: reviewer.role },
            };
            const home = homeRouter.createCaller(context);
            const localization = localizationRouter.createCaller(context);
            const value = z.object({
              locale: z.string(),
              key: z.string(),
              value: z.string(),
            });
            published = await translationPublicationScope.run(
              { reviewerId: ctx.session.user.id, operation: draft.operation },
              async (): Promise<{
                messageLocale: string | null;
                homeInvalidated: boolean;
              }> => {
                switch (draft.operation) {
                  case "localization.setString": {
                    const parsed = value.parse(draft.payload);
                    await localization.setString(parsed);
                    return {
                      messageLocale: parsed.locale,
                      homeInvalidated: false,
                    };
                  }
                  case "home.setContent":
                    await home.setContent(value.parse(draft.payload));
                    return { messageLocale: null, homeInvalidated: true };
                  case "home.setNewsTranslation":
                    await home.setNewsTranslation(
                      z
                        .object({
                          postId: z.string(),
                          locale: z.string(),
                          title: z.string(),
                          body: z.string(),
                        })
                        .parse(draft.payload),
                    );
                    return { messageLocale: null, homeInvalidated: true };
                  case "home.setSectionTranslation":
                    await home.setSectionTranslation(
                      z
                        .object({
                          sectionId: z.string(),
                          locale: z.string(),
                          title: z.string(),
                          body: z.string(),
                        })
                        .parse(draft.payload),
                    );
                    return { messageLocale: null, homeInvalidated: true };
                  case "home.setPageTitle":
                    await home.setPageTitle(
                      z
                        .object({
                          id: z.string(),
                          locale: z.string(),
                          value: z.string(),
                        })
                        .parse(draft.payload),
                    );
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
