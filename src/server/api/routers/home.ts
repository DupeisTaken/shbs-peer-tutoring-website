import {
  requireTranslationLocale,
  withTranslationWrite,
} from "~/server/translation-destination";
import {
  inTransaction,
  lockEntity,
  type TransactionDb,
} from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { isLocale } from "~/i18n/config";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import {
  isReservedPageSlug,
  reservedPageSlugMessage,
  slugify,
  uniquePageSlug,
} from "~/server/home/slugs";
import { POLICY_SLUGS, lockPolicy } from "~/server/policy-acceptance";
import { proposeTranslation } from "~/server/translation-drafts";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import {
  createTRPCRouter,
  translatorProcedure as baseTranslatorProcedure,
  adminProcedure as baseAdminProcedure,
} from "~/server/api/trpc";
import {
  approvalScope,
  databaseScope,
  deferUntilCommit,
  translationPublicationScope,
} from "~/server/db-scope";
import { invalidateHomeCache } from "~/server/home/cache";
import { invalidateHomeImageCache } from "~/server/home/image-cache";

const invalidateOnHomeMutation = async <T extends { ok: boolean }>({
  next,
  type,
}: {
  next: () => Promise<T>;
  type: string;
}) => {
  const result = await next();
  if (
    type === "mutation" &&
    result.ok &&
    !translationPublicationScope.getStore()
  ) {
    if (
      !deferUntilCommit(async () => {
        invalidateHomeCache();
      })
    ) {
      invalidateHomeCache();
    }
  }
  return result;
};

const translatorProcedure = baseTranslatorProcedure.use(invalidateOnHomeMutation);
const adminProcedure = baseAdminProcedure.use(invalidateOnHomeMutation);
import {
  GLOBAL_LOCALE,
  HOME_FIELDS,
  isHomeFieldKey,
  storageLocale,
} from "~/server/home/content";
import { getAboutPageMode } from "~/server/home/about";
import {
  ABOUT_CUSTOM_MODE_KEY,
  ABOUT_PAGE_SLUG,
  buildStarterAboutBlocks,
  buildStarterAboutTitle,
} from "~/lib/about-content";
import { landingDefault } from "~/server/home/defaults";
import {
  DEFAULT_LAYOUT,
  isSafeImageId,
  layoutSchema,
  type Block,
} from "~/server/home/blocks";
import { pageOwnerKey } from "~/server/home/pages";
import { programDayStart } from "~/lib/program-time";
import { getProgramTimeZone } from "~/server/program/time-zone";
import {
  MAX_HOME_LINE_VALUE_LENGTH,
  MAX_HOME_MULTILINE_VALUE_LENGTH,
  MAX_TRANSLATION_LOCALE_LENGTH,
  translationSetterInputs,
} from "~/lib/translation-intent";
import { dispatchTranslationWrite } from "~/server/translation-intents";

/** Parse a Program News publication date in the configured program timezone so date-only
 * picker strings round-trip identically across positive, negative, and UTC offsets. */
export function parseNewsPublishedAt(value: string, timeZone: string): Date {
  try {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return programDayStart(value, timeZone);
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error("Invalid publish date.");
    }
    return parsed;
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Invalid publish date.",
    });
  }
}

const NEWS_STATUS = z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]);

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Owner of a block layout: the landing page, or a custom page by id. */
const ownerInput = z.string().regex(/^(landing|page:[a-z0-9]+)$/);

const DRAFT_BASELINE_KEYS = new Set(["_destinationBaseline"]);

const HOME_ADMIN_ROLES = ["HEAD", "ADMIN"] as const;

/**
 * Re-verify live HEAD/ADMIN authority under `User FOR SHARE` after acquiring
 * `identity:username-namespace`, preventing TOCTOU commits by concurrently
 * demoted, suspended, merged, or recovery-voided actors.
 */
async function lockActiveHomeAdmin(tx: TransactionDb, userId: string) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
  const liveActor = await tx.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      username: true,
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !liveActor ||
    liveActor.suspendedAt ||
    liveActor.mergedIntoId ||
    liveActor.recoveryVoidedAt ||
    !(HOME_ADMIN_ROLES as readonly string[]).includes(liveActor.role)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Administrator access required.",
    });
  }
  return liveActor;
}

const IMAGE_URL_EXTRACT_RE =
  /(?:\\?\/)api(?:\\?\/)images(?:\\?\/)((?:[A-Za-z0-9_-]|%[0-9A-Fa-f]{2})+)(?![A-Za-z0-9_-])/g;

/**
 * Extracts every `HomeImage` ID referenced by a JSON block payload via `imageId`
 * properties or `/api/images/<id>` URLs (matching `jsonReferencesImage` / `deleteImage`).
 */
export function extractReferencedImageIds(value: unknown): string[] {
  const ids = new Set<string>();
  const visit = (node: unknown) => {
    if (typeof node === "string") {
      IMAGE_URL_EXTRACT_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = IMAGE_URL_EXTRACT_RE.exec(node)) !== null) {
        const raw = match[1];
        if (!raw) continue;
        try {
          ids.add(decodeURIComponent(raw));
        } catch {
          ids.add(raw);
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node && typeof node === "object") {
      const record = node as Record<string, unknown>;
      if (typeof record.imageId === "string" && record.imageId.length > 0) {
        ids.add(record.imageId);
      }
      for (const v of Object.values(record)) {
        visit(v);
      }
    }
  };
  visit(value);
  return [...ids];
}

/** Collects every locale key stored inside localized block fields (mirroring `stripLocaleFromBlock`). */
function collectBlockLocales(blocks: readonly Block[], out: Set<string>): void {
  for (const block of blocks) {
    if (block.type === "RICH_TEXT") {
      for (const locale of Object.keys(block.text)) out.add(locale);
    } else if (block.type === "IMAGE") {
      if (block.caption) {
        for (const locale of Object.keys(block.caption)) out.add(locale);
      }
    } else if (block.type === "BUTTONS") {
      for (const button of block.buttons) {
        for (const locale of Object.keys(button.label)) out.add(locale);
      }
    } else if (block.type === "COLUMNS") {
      for (const column of block.columns) {
        collectBlockLocales(column, out);
      }
    }
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matches `/api/images/<imageId>` (including URL-encoded variants and JSON-escaped slashes)
 * with a trailing ID boundary so `img-1` never false-matches `img-10` or `img-1_copy`.
 */
export function textReferencesImageUrl(text: string, imageId: string): boolean {
  if (!imageId || !text) return false;
  const variants = new Set([imageId, encodeURIComponent(imageId)]);
  const idPattern = [...variants].map(escapeRegExp).join("|");
  const pattern = new RegExp(
    `(?:\\\\?/)api(?:\\\\?/)images(?:\\\\?/)(?:${idPattern})(?![A-Za-z0-9_-])`,
  );
  return pattern.test(text);
}

/** Checks whether a HomeContent (key, value) entry references `imageId`. */
export function homeContentReferencesImage(
  _key: string,
  value: string,
  imageId: string,
): boolean {
  if (imageId && value.trim() === imageId) {
    return true;
  }
  return textReferencesImageUrl(value, imageId);
}

/** Recursively scans JSON blocks or payloads for `imageId` fields or `/api/images/<id>` URLs. */
export function jsonReferencesImage(
  value: unknown,
  imageId: string,
  options: { skipKeys?: ReadonlySet<string> } = {},
): boolean {
  if (typeof value === "string") {
    return textReferencesImageUrl(value, imageId);
  }
  if (Array.isArray(value)) {
    return value.some((item) => jsonReferencesImage(item, imageId, options));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.imageId === imageId) return true;
    for (const [k, v] of Object.entries(record)) {
      if (options.skipKeys?.has(k)) continue;
      if (jsonReferencesImage(v, imageId, options)) return true;
    }
  }
  return false;
}

/** Checks whether a pending TranslationDraft payload references `imageId`. */
export function translationDraftReferencesImage(
  operation: string,
  payload: unknown,
  imageId: string,
): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  if (
    operation === "home.setContent" &&
    typeof record.key === "string" &&
    typeof record.value === "string" &&
    homeContentReferencesImage(record.key, record.value, imageId)
  ) {
    return true;
  }
  return jsonReferencesImage(record, imageId, {
    skipKeys: DRAFT_BASELINE_KEYS,
  });
}

/** Checks whether a pending ApprovalRequest payload references `imageId`. */
export function approvalRequestReferencesImage(
  operation: string,
  payload: unknown,
  imageId: string,
): boolean {
  if (operation === "home.deleteImage") return false;
  const raw =
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    "json" in payload
      ? payload.json
      : payload;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const record = raw as Record<string, unknown>;
  if (
    operation === "home.setContent" &&
    typeof record.key === "string" &&
    typeof record.value === "string" &&
    homeContentReferencesImage(record.key, record.value, imageId)
  ) {
    return true;
  }
  if (operation === "home.setImageAlt" && record.id === imageId) {
    return true;
  }
  return jsonReferencesImage(record, imageId);
}

/**
 * Editor API for the public landing page (/admin/landing). Gated by `translatorProcedure`
 * (elevated staff or a `canTranslate` user). Public rendering does NOT go through here — the
 * landing server component reads `src/server/home/{content,news}.ts` directly. Image upload is a
 * route handler (`/api/admin/home-images`); listing/deleting images lives here.
 */
export const homeRouter = createTRPCRouter({
  // ---- Fixed text slots -----------------------------------------------------

  /** Every landing slot for a locale: its bundled default + the current override (if any). */
  content: translatorProcedure
    .input(z.object({ locale: z.string().min(1).max(MAX_TRANSLATION_LOCALE_LENGTH) }))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db.homeContent.findMany({
        where: { locale: { in: Array.from(new Set([input.locale, "en"])) } },
        select: { key: true, locale: true, value: true },
      });
      return HOME_FIELDS.map((field) => {
        const want = storageLocale(field.key, input.locale);
        const override =
          rows.find((r) => r.key === field.key && r.locale === want)?.value ??
          null;
        return {
          key: field.key,
          kind: field.kind,
          global: Boolean(field.global),
          hasAppTitle: Boolean(field.hasAppTitle),
          default:
            field.kind === "image"
              ? null
              : landingDefault(input.locale, field.key),
          override,
        };
      });
    }),

  /** Set an override; blank — or text equal to the bundled default — clears it (revert). */
  setContent: translatorProcedure
    .input(translationSetterInputs["home.setContent"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return dispatchTranslationWrite({
        db: ctx.db,
        session: ctx.session,
        operation: "home.setContent",
        intent,
        business: input,
        work: async (tx, actorSession) => {
          const targetLocale = await requireTranslationLocale(tx, input.locale);
          const field = HOME_FIELDS.find((f) => f.key === input.key);
          if (!field || !isHomeFieldKey(input.key)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Unknown content key.",
            });
          }
          const maxLen =
            field.kind === "line"
              ? MAX_HOME_LINE_VALUE_LENGTH
              : MAX_HOME_MULTILINE_VALUE_LENGTH;
          if (field.kind !== "image" && input.value.length > maxLen) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Content value exceeds maximum length (${maxLen} characters).`,
            });
          }
          if (field.kind === "image") {
            const trimmed = input.value.trim();
            if (trimmed.length > 0) {
              if (!isSafeImageId(trimmed)) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: "Invalid image ID.",
                });
              }
              await lockEntity(tx, "home:images");
              const existingImage = await tx.homeImage.findUnique({
                where: { id: trimmed },
                select: { id: true },
              });
              if (!existingImage) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message:
                    "Referenced image no longer exists. Reload and choose an existing image.",
                });
              }
            }
          }
          const draftId = await proposeTranslation(
            tx,
            actorSession,
            "home.setContent",
            { ...input, locale: targetLocale },
          );
          if (draftId) return { result: { ok: true, cleared: false }, draftId };
          const locale = storageLocale(input.key, targetLocale);
          const value = input.value;
          const def = landingDefault(targetLocale, input.key);
          if (!value.trim() || value === def) {
            await tx.homeContent.deleteMany({
              where: { key: input.key, locale },
            });
            return { result: { ok: true, cleared: true } };
          }
          await tx.homeContent.upsert({
            where: { key_locale: { key: input.key, locale } },
            update: { value, updatedByName: actorSession.user.name },
            create: {
              key: input.key,
              locale,
              value,
              updatedByName: actorSession.user.name,
            },
          });
          return { result: { ok: true, cleared: false } };
        },
      });
    }),

  // ---- Program news ---------------------------------------------------------

  /** All posts (any status) with their translations, for the admin list. */
  news: translatorProcedure.query(async ({ ctx }) => {
    const posts = await ctx.db.newsPost.findMany({
      orderBy: [
        { pinned: "desc" },
        { publishedAt: "desc" },
        { createdAt: "desc" },
      ],
      select: {
        id: true,
        status: true,
        pinned: true,
        publishedAt: true,
        createdByName: true,
        createdAt: true,
        updatedAt: true,
        translations: { select: { locale: true, title: true, body: true } },
      },
    });
    return posts;
  }),

  /** Create a draft post with its required English translation. */
  createNews: adminProcedure
    .input(
      z.object({
        title: z.string().trim().min(1).max(200),
        body: z.string().max(20_000),
      }),
    )
    .mutation(({ ctx, input }) =>
      withTranslationWrite(
        ctx.db,
        async (tx, liveActor) => {
          const actorName =
            liveActor?.name ?? liveActor?.username ?? ctx.session.user.name;
          const post = await tx.newsPost.create({
            data: {
              createdByName: actorName,
              translations: {
                create: { locale: "en", title: input.title, body: input.body },
              },
            },
            select: { id: true },
          });
          return post;
        },
        { id: ctx.session.user.id, allowedRoles: HOME_ADMIN_ROLES },
      ),
    ),

  /** Update lifecycle / ordering / date. Publishing stamps the date if not already set. */
  updateNews: adminProcedure
    .input(
      z.object({
        id: z.string(),
        status: NEWS_STATUS.optional(),
        pinned: z.boolean().optional(),
        // Date string (yyyy-mm-dd or ISO) or null to clear.
        publishedAt: z.string().nullable().optional(),
        expectedUpdatedAt: expectedUpdatedAt.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockActiveHomeAdmin(tx, ctx.session.user.id);
        await lockEntity(tx, `home:news:${input.id}`);
        const post = await tx.newsPost.findUnique({
          where: { id: input.id },
          select: { status: true, publishedAt: true, updatedAt: true },
        });
        if (!post) throw new TRPCError({ code: "NOT_FOUND" });
        if (
          input.expectedUpdatedAt !== undefined &&
          post.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This news post changed. Reload before saving.",
          });
        }

        const data: {
          status?: "DRAFT" | "PUBLISHED" | "ARCHIVED";
          pinned?: boolean;
          publishedAt?: Date | null;
        } = {};
        if (input.status) data.status = input.status;
        if (input.pinned !== undefined) data.pinned = input.pinned;
        if (input.publishedAt !== undefined) {
          if (input.publishedAt) {
            const timeZone = await getProgramTimeZone(tx);
            data.publishedAt = parseNewsPublishedAt(input.publishedAt, timeZone);
          } else {
            data.publishedAt = null;
          }
        }
        // Stamp a publish date the first time it goes live and none was given.
        if (
          input.status === "PUBLISHED" &&
          !post.publishedAt &&
          data.publishedAt === undefined
        ) {
          data.publishedAt = new Date();
        }
        await tx.newsPost.update({ where: { id: input.id }, data });
        return { ok: true };
      }),
    ),

  /** Add or edit one locale's title + body. */
  setNewsTranslation: translatorProcedure
    .input(translationSetterInputs["home.setNewsTranslation"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return dispatchTranslationWrite({
        db: ctx.db,
        session: ctx.session,
        operation: "home.setNewsTranslation",
        intent,
        business: input,
        work: async (tx, actorSession) => {
          const locale = await requireTranslationLocale(tx, input.locale);
          const draftId = await proposeTranslation(
            tx,
            actorSession,
            "home.setNewsTranslation",
            { ...input, locale },
          );
          if (draftId) return { result: { ok: true }, draftId };
          await tx.newsTranslation.upsert({
            where: {
              postId_locale: { postId: input.postId, locale },
            },
            update: { title: input.title, body: input.body },
            create: {
              postId: input.postId,
              locale,
              title: input.title,
              body: input.body,
            },
          });
          return { result: { ok: true } };
        },
      });
    }),

  /** Remove a translation. The `en` fallback can't be removed. */
  removeNewsTranslation: adminProcedure
    .input(
      z.object({
        postId: z.string(),
        locale: z.string().max(MAX_TRANSLATION_LOCALE_LENGTH),
      }),
    )
    .mutation(({ ctx, input }) =>
      withTranslationWrite(
        ctx.db,
        async (tx) => {
          if (input.locale === "en") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "The English version is the fallback and can't be removed.",
            });
          }
          await tx.newsTranslation.deleteMany({
            where: { postId: input.postId, locale: input.locale },
          });
          return { ok: true };
        },
        { id: ctx.session.user.id, allowedRoles: HOME_ADMIN_ROLES },
      ),
    ),

  /** Hard-delete a post (and its translations). Archiving via updateNews is the reversible default. */
  deleteNews: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      withTranslationWrite(
        ctx.db,
        async (tx) => {
          await lockEntity(tx, `home:news:${input.id}`);
          await tx.newsPost.delete({ where: { id: input.id } });
          return { ok: true };
        },
        { id: ctx.session.user.id, allowedRoles: HOME_ADMIN_ROLES },
      ),
    ),

  // ---- Image library --------------------------------------------------------

  /** Uploaded images (metadata only — bytes are served from /api/images/[id]). */
  images: translatorProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.homeImage.findMany({
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        alt: true,
        mimeType: true,
        byteSize: true,
        createdByName: true,
        createdAt: true,
      },
    });
    return rows.map((r) => ({ ...r, url: `/api/images/${r.id}` }));
  }),

  setImageAlt: adminProcedure
    .input(
      z.object({
        id: z.string(),
        alt: z.string().max(300),
        expectedAlt: z.string().nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockActiveHomeAdmin(tx, ctx.session.user.id);
        await lockEntity(tx, "home:images");
        if (input.expectedAlt !== undefined) {
          const current = await tx.homeImage.findUnique({
            where: { id: input.id },
            select: { alt: true },
          });
          if (!current || (current.alt ?? null) !== input.expectedAlt) {
            staleConflict();
          }
        }
        await tx.homeImage.update({
          where: { id: input.id },
          data: { alt: input.alt.trim() || null },
        });
        return { ok: true };
      }),
    ),

  deleteImage: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const currentApprovalId = approvalScope.getStore();
      await withTranslationWrite(
        ctx.db,
        async (tx) => {
          // Canonical lock order: username-namespace -> translation:destinations
          // -> User FOR SHARE -> home:images -> sorted policy:<slug> locks.
          // Serializes against concurrent CMS, policy, translation, and
          // approval-queue writes without deadlocking against approval replay
          // or policy consent.
          await lockEntity(tx, "home:images");
          for (const slug of POLICY_SLUGS) {
            await lockPolicy(tx, slug);
          }

        const existing = await tx.homeImage.findUnique({
          where: { id: input.id },
          select: { id: true },
        });
        if (!existing) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Image not found.",
          });
        }

        const encodedId = encodeURIComponent(input.id);
        const valueWhere =
          encodedId === input.id
            ? { value: { contains: input.id } }
            : {
                OR: [
                  { value: { contains: input.id } },
                  { value: { contains: encodedId } },
                ],
              };
        const bodyWhere =
          encodedId === input.id
            ? { body: { contains: input.id } }
            : {
                OR: [
                  { body: { contains: input.id } },
                  { body: { contains: encodedId } },
                ],
              };

        // Draft/archived CMS content, live policies, pending translation drafts, and pending
        // approval requests still own their images; deleting one would break restore or approval.
        const [
          fixedRows,
          newsRows,
          sectionRows,
          policyRows,
          layouts,
          pendingDrafts,
          pendingApprovals,
        ] = await Promise.all([
          tx.homeContent.findMany({
            where: valueWhere,
            select: { key: true, value: true },
          }),
          tx.newsTranslation.findMany({
            where: bodyWhere,
            select: { body: true },
          }),
          tx.landingSectionTranslation.findMany({
            where: bodyWhere,
            select: { body: true },
          }),
          tx.policyDocument.findMany({
            where: bodyWhere,
            select: { body: true },
          }),
          tx.pageLayout.findMany({ select: { blocks: true } }),
          tx.translationDraft.findMany({
            where: { state: "PENDING" },
            select: { operation: true, payload: true },
          }),
          tx.approvalRequest.findMany({
            where: {
              state: "PENDING",
              operation: { not: "home.deleteImage" },
              ...(currentApprovalId ? { id: { not: currentApprovalId } } : {}),
            },
            select: { operation: true, payload: true },
          }),
        ]);

        if (
          fixedRows.some((row) =>
            homeContentReferencesImage(row.key, row.value, input.id),
          ) ||
          newsRows.some((row) => textReferencesImageUrl(row.body, input.id)) ||
          sectionRows.some((row) =>
            textReferencesImageUrl(row.body, input.id),
          ) ||
          policyRows.some((row) =>
            textReferencesImageUrl(row.body, input.id),
          ) ||
          layouts.some((row) => jsonReferencesImage(row.blocks, input.id))
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This image is used by website content. Replace its references before deleting it.",
          });
        }

        if (
          pendingDrafts.some((draft) =>
            translationDraftReferencesImage(
              draft.operation,
              draft.payload,
              input.id,
            ),
          ) ||
          pendingApprovals.some((request) =>
            approvalRequestReferencesImage(
              request.operation,
              request.payload,
              input.id,
            ),
          )
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This image is referenced by a pending translation draft or approval request. Resolve those pending changes before deleting it.",
          });
        }

        await tx.homeImage.delete({ where: { id: input.id } });
        },
        { id: ctx.session.user.id, allowedRoles: HOME_ADMIN_ROLES },
      );

      const deferred = deferUntilCommit(async () => {
        invalidateHomeImageCache(input.id);
      });
      if (!deferred && "$transaction" in ctx.db && !databaseScope.getStore()) {
        invalidateHomeImageCache(input.id);
      }
      return { ok: true };
    }),

  // ---- Expandable landing sections (accordion panels) -----------------------

  /** All sections (any visibility) in display order, with their translations, for the admin list. */
  sections: translatorProcedure.query(async ({ ctx }) => {
    return ctx.db.landingSection.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        sortOrder: true,
        published: true,
        openByDefault: true,
        mode: true,
        slug: true,
        createdByName: true,
        createdAt: true,
        updatedAt: true,
        translations: { select: { locale: true, title: true, body: true } },
      },
    });
  }),

  /** Create a hidden section with its required English translation, appended to the end. */
  createSection: adminProcedure
    .input(
      z.object({
        title: z.string().trim().min(1).max(200),
        body: z.string().max(20_000),
      }),
    )
    .mutation(({ ctx, input }) =>
      withTranslationWrite(
        ctx.db,
        async (tx, liveActor) => {
          await lockEntity(tx, "home:sections");
          const actorName =
            liveActor?.name ?? liveActor?.username ?? ctx.session.user.name;
          const max = await tx.landingSection.aggregate({
            _max: { sortOrder: true },
          });
          const section = await tx.landingSection.create({
            data: {
              sortOrder: (max._max.sortOrder ?? 0) + 1,
              createdByName: actorName,
              translations: {
                create: { locale: "en", title: input.title, body: input.body },
              },
            },
            select: { id: true },
          });
          return section;
        },
        { id: ctx.session.user.id, allowedRoles: HOME_ADMIN_ROLES },
      ),
    ),

  /** Toggle visibility / expanded-by-default / inline-vs-page mode (+ its detail-page slug). */
  updateSection: adminProcedure
    .input(
      z.object({
        id: z.string(),
        published: z.boolean().optional(),
        openByDefault: z.boolean().optional(),
        mode: z.enum(["INLINE", "PAGE"]).optional(),
        // Lowercase letters/digits/hyphens; blank lets the server derive one from the title.
        slug: z
          .string()
          .trim()
          .max(60)
          .regex(
            /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
            "Use lowercase letters, numbers and hyphens.",
          )
          .or(z.literal(""))
          .optional(),
        expectedUpdatedAt: expectedUpdatedAt.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockActiveHomeAdmin(tx, ctx.session.user.id);
        // The namespace is shared by custom pages and PAGE-mode landing sections.
        await lockEntity(tx, "home:page-slugs");
        const data: {
          published?: boolean;
          openByDefault?: boolean;
          mode?: "INLINE" | "PAGE";
          slug?: string;
        } = {};
        if (input.published !== undefined) data.published = input.published;
        if (input.openByDefault !== undefined)
          data.openByDefault = input.openByDefault;
        if (input.mode !== undefined) data.mode = input.mode;

        const current = await tx.landingSection.findUnique({
          where: { id: input.id },
          select: {
            slug: true,
            mode: true,
            updatedAt: true,
            translations: { select: { locale: true, title: true } },
          },
        });
        if (!current) throw new TRPCError({ code: "NOT_FOUND" });
        if (
          input.expectedUpdatedAt !== undefined &&
          current.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This landing section changed. Reload before saving.",
          });
        }

        const goingToPage = (input.mode ?? current.mode) === "PAGE";
        // An explicit slug wins; otherwise a PAGE section without one gets a slug derived from its title.
        let desiredSlug: string | undefined;
        if (input.slug) {
          if (isReservedPageSlug(input.slug)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: reservedPageSlugMessage(input.slug),
            });
          }
          desiredSlug = input.slug;
        } else if (goingToPage && !current.slug) {
          const enTitle =
            current.translations.find((tr) => tr.locale === "en")?.title ??
            current.translations[0]?.title ??
            "section";
          desiredSlug = slugify(enTitle) || "section";
        }
        if (desiredSlug) {
          data.slug = await uniquePageSlug(tx, desiredSlug, {
            sectionId: input.id,
          });
        }

        await tx.landingSection.update({ where: { id: input.id }, data });
        return { ok: true };
      }),
    ),

  /** Persist a new display order (ids in the desired order). */
  reorderSections: adminProcedure
    .input(
      z.object({
        ids: z.array(z.string()).min(1).max(200),
        expectedIds: z.array(z.string()).max(200).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockActiveHomeAdmin(tx, ctx.session.user.id);
        await lockEntity(tx, "home:sections");
        if (input.expectedIds !== undefined) {
          const rows = await tx.landingSection.findMany({
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: { id: true },
          });
          const currentIds = rows.map((row) => row.id);
          if (
            JSON.stringify(currentIds) !== JSON.stringify(input.expectedIds) ||
            input.ids.length !== currentIds.length ||
            new Set(input.ids).size !== currentIds.length ||
            currentIds.some((id) => !input.ids.includes(id))
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Landing sections changed. Reload before reordering.",
            });
          }
        }
        for (let i = 0; i < input.ids.length; i++) {
          await tx.landingSection.update({
            where: { id: input.ids[i]! },
            data: { sortOrder: i },
          });
        }
        return { ok: true };
      }),
    ),

  setSectionTranslation: translatorProcedure
    .input(translationSetterInputs["home.setSectionTranslation"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return dispatchTranslationWrite({
        db: ctx.db,
        session: ctx.session,
        operation: "home.setSectionTranslation",
        intent,
        business: input,
        work: async (tx, actorSession) => {
          const locale = await requireTranslationLocale(tx, input.locale);
          const draftId = await proposeTranslation(
            tx,
            actorSession,
            "home.setSectionTranslation",
            { ...input, locale },
          );
          if (draftId) return { result: { ok: true }, draftId };
          await tx.landingSectionTranslation.upsert({
            where: {
              sectionId_locale: {
                sectionId: input.sectionId,
                locale,
              },
            },
            update: { title: input.title, body: input.body },
            create: {
              sectionId: input.sectionId,
              locale,
              title: input.title,
              body: input.body,
            },
          });
          return { result: { ok: true } };
        },
      });
    }),

  removeSectionTranslation: adminProcedure
    .input(
      z.object({
        sectionId: z.string(),
        locale: z.string().max(MAX_TRANSLATION_LOCALE_LENGTH),
      }),
    )
    .mutation(({ ctx, input }) =>
      withTranslationWrite(
        ctx.db,
        async (tx) => {
          if (input.locale === "en") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "The English version is the fallback and can't be removed.",
            });
          }
          await tx.landingSectionTranslation.deleteMany({
            where: { sectionId: input.sectionId, locale: input.locale },
          });
          return { ok: true };
        },
        { id: ctx.session.user.id, allowedRoles: HOME_ADMIN_ROLES },
      ),
    ),

  deleteSection: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      withTranslationWrite(
        ctx.db,
        async (tx) => {
          await lockEntity(tx, "home:sections");
          await tx.landingSection.delete({ where: { id: input.id } });
          return { ok: true };
        },
        { id: ctx.session.user.id, allowedRoles: HOME_ADMIN_ROLES },
      ),
    ),

  // ---- Block layout (landing page or a custom page) -------------------------

  /** A container's block layout and revision timestamp. "landing" falls back to the default page; a page to an empty list. */
  layout: translatorProcedure
    .input(z.object({ owner: ownerInput.default("landing") }))
    .query(async ({ ctx, input }) => {
      const row = await ctx.db.pageLayout.findUnique({
        where: { ownerKey: input.owner },
        select: { blocks: true, updatedAt: true },
      });
      const fallback = input.owner === "landing" ? [...DEFAULT_LAYOUT] : [];
      if (!row) {
        return { blocks: fallback, updatedAt: null as Date | null };
      }
      const parsed = layoutSchema.safeParse(row.blocks);
      return {
        blocks: parsed.success ? parsed.data : fallback,
        updatedAt: row.updatedAt,
      };
    }),

  /** Persist the whole block array for a container (one document). First save creates the row. */
  setLayout: adminProcedure
    .input(
      z.object({
        owner: ownerInput,
        blocks: layoutSchema,
        expectedUpdatedAt: expectedUpdatedAt.nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      withTranslationWrite(
        ctx.db,
        async (tx, liveActor) => {
          // Canonical lock order: username-namespace -> translation:destinations
          // -> User FOR SHARE -> home:images -> home:layout:<owner>.
          // Serializes against home.deleteImage, i18n.deleteLanguage, and home.deletePage.
          await lockEntity(tx, "home:images");
          await lockEntity(tx, `home:layout:${input.owner}`);

          if (input.owner.startsWith("page:")) {
            const pageId = input.owner.slice("page:".length);
            const page = await tx.customPage.findUnique({
              where: { id: pageId },
              select: { id: true },
            });
            if (!page) {
              throw new TRPCError({
                code: "NOT_FOUND",
                message: "Custom page not found.",
              });
            }
          }

          const locales = new Set<string>();
          collectBlockLocales(input.blocks, locales);
          const customLocales = [...locales].filter(
            (locale) => !isLocale(locale),
          );
          if (customLocales.length > 0) {
            const existingLanguages = await tx.language.findMany({
              where: { code: { in: customLocales } },
              select: { code: true },
            });
            if (existingLanguages.length !== customLocales.length) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "This language is no longer available. Reload and choose an existing language.",
              });
            }
          }

          const referencedImageIds = extractReferencedImageIds(input.blocks);
          if (referencedImageIds.length > 0) {
            const existingImages = await tx.homeImage.findMany({
              where: { id: { in: referencedImageIds } },
              select: { id: true },
            });
            if (existingImages.length !== referencedImageIds.length) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "One or more referenced images no longer exist. Reload and choose an existing image.",
              });
            }
          }

          if (input.expectedUpdatedAt !== undefined) {
            const existing = await tx.pageLayout.findUnique({
              where: { ownerKey: input.owner },
              select: { updatedAt: true },
            });
            const liveTime = existing ? existing.updatedAt.getTime() : null;
            const expectedTime = input.expectedUpdatedAt
              ? input.expectedUpdatedAt.getTime()
              : null;
            if (liveTime !== expectedTime) {
              throw new TRPCError({
                code: "CONFLICT",
                message: "The page layout changed. Reload before saving.",
              });
            }
          }

          const actorName =
            liveActor?.name ?? liveActor?.username ?? ctx.session.user.name;
          const blocks = input.blocks as object;
          await tx.pageLayout.upsert({
            where: { ownerKey: input.owner },
            update: { blocks, updatedByName: actorName },
            create: {
              ownerKey: input.owner,
              blocks,
              updatedByName: actorName,
            },
          });
          return { ok: true };
        },
        { id: ctx.session.user.id, allowedRoles: HOME_ADMIN_ROLES },
      ),
    ),

  // ---- Custom pages (standalone /p/<slug> pages) ----------------------------

  /** All custom pages (any visibility), in nav order, for the admin list. */
  pages: translatorProcedure.query(({ ctx }) =>
    ctx.db.customPage.findMany({
      orderBy: [{ navOrder: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        slug: true,
        title: true,
        published: true,
        showInNav: true,
        navOrder: true,
        createdByName: true,
        updatedAt: true,
      },
    }),
  ),

  /** Create an unpublished page with an English title and a slug derived from it. */
  createPage: adminProcedure
    .input(z.object({ title: z.string().trim().min(1).max(200) }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        const liveActor = await lockActiveHomeAdmin(tx, ctx.session.user.id);
        // The namespace is shared by custom pages and PAGE-mode landing sections.
        await lockEntity(tx, "home:page-slugs");
        const slug = await uniquePageSlug(
          tx,
          slugify(input.title) || "page",
          {},
        );
        const max = await tx.customPage.aggregate({
          _max: { navOrder: true },
        });
        const actorName =
          liveActor.name ?? liveActor.username ?? ctx.session.user.name;
        const page = await tx.customPage.create({
          data: {
            slug,
            title: { en: input.title },
            navOrder: (max._max.navOrder ?? 0) + 1,
            createdByName: actorName,
          },
          select: { id: true },
        });
        return page;
      }),
    ),

  /** Update a page's flags / slug / nav order. */
  updatePage: adminProcedure
    .input(
      z.object({
        id: z.string(),
        published: z.boolean().optional(),
        showInNav: z.boolean().optional(),
        navOrder: z.number().int().min(-100_000).max(100_000).optional(),
        slug: z
          .string()
          .trim()
          .max(60)
          .regex(SLUG_RE, "Use lowercase letters, numbers and hyphens.")
          .optional(),
        expectedUpdatedAt: expectedUpdatedAt.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockActiveHomeAdmin(tx, ctx.session.user.id);
        // The namespace is shared by custom pages and PAGE-mode landing sections.
        await lockEntity(tx, "home:page-slugs");
        const data: {
          published?: boolean;
          showInNav?: boolean;
          navOrder?: number;
          slug?: string;
        } = {};
        if (input.published !== undefined) data.published = input.published;
        if (input.showInNav !== undefined) data.showInNav = input.showInNav;
        if (input.navOrder !== undefined) data.navOrder = input.navOrder;
        const current = await tx.customPage.findUnique({
          where: { id: input.id },
          select: { slug: true, updatedAt: true },
        });
        if (!current) throw new TRPCError({ code: "NOT_FOUND" });
        if (
          input.expectedUpdatedAt !== undefined &&
          current.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This custom page changed. Reload before saving.",
          });
        }
        if (input.slug) {
          const allowAboutSlug = current.slug === ABOUT_PAGE_SLUG;
          if (isReservedPageSlug(input.slug, { allowAboutSlug })) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: reservedPageSlugMessage(input.slug),
            });
          }
          data.slug = await uniquePageSlug(tx, input.slug, {
            pageId: input.id,
            allowAboutSlug,
          });
        }
        await tx.customPage.update({ where: { id: input.id }, data });
        if (
          current.slug === ABOUT_PAGE_SLUG &&
          data.slug &&
          data.slug !== ABOUT_PAGE_SLUG
        ) {
          await tx.homeContent.deleteMany({
            where: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
          });
        }
        return { ok: true };
      }),
    ),

  /** Set one locale of a page's title (blank clears it; en is the fallback). */
  setPageTitle: translatorProcedure
    .input(translationSetterInputs["home.setPageTitle"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return dispatchTranslationWrite({
        db: ctx.db,
        session: ctx.session,
        operation: "home.setPageTitle",
        intent,
        business: input,
        work: async (tx, actorSession) => {
          const locale = await requireTranslationLocale(tx, input.locale);
          const draftId = await proposeTranslation(
            tx,
            actorSession,
            "home.setPageTitle",
            { ...input, locale },
          );
          if (draftId) return { result: { ok: true }, draftId };
          const page = await tx.customPage.findUnique({
            where: { id: input.id },
            select: { title: true },
          });
          if (!page) throw new TRPCError({ code: "NOT_FOUND" });
          const title = { ...(page.title as Record<string, string>) };
          if (input.value.trim()) title[locale] = input.value.trim();
          else delete title[locale];
          await tx.customPage.update({
            where: { id: input.id },
            data: { title },
          });
          return { result: { ok: true } };
        },
      });
    }),

  /** Persist page order (ids in the desired order) — drives nav order. */
  reorderPages: adminProcedure
    .input(
      z.object({
        ids: z.array(z.string()).min(1).max(200),
        expectedIds: z.array(z.string()).max(200).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockActiveHomeAdmin(tx, ctx.session.user.id);
        await lockEntity(tx, "home:page-slugs");
        if (input.expectedIds !== undefined) {
          const rows = await tx.customPage.findMany({
            orderBy: [{ navOrder: "asc" }, { createdAt: "asc" }],
            select: { id: true },
          });
          const currentIds = rows.map((row) => row.id);
          if (
            JSON.stringify(currentIds) !== JSON.stringify(input.expectedIds) ||
            input.ids.length !== currentIds.length ||
            new Set(input.ids).size !== currentIds.length ||
            currentIds.some((id) => !input.ids.includes(id))
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Custom pages changed. Reload before reordering.",
            });
          }
        }
        for (let i = 0; i < input.ids.length; i++) {
          await tx.customPage.update({
            where: { id: input.ids[i]! },
            data: { navOrder: i },
          });
        }
        return { ok: true };
      }),
    ),

  // ---- Dedicated About page alternative mode --------------------------------

  /** Current About page mode (built-in dedicated page vs. custom editor alternative). */
  aboutMode: translatorProcedure.query(({ ctx }) => getAboutPageMode(ctx.db)),

  /**
   * Toggle whether /about renders the custom editor-authored page (slug "about") instead of
   * the built-in dedicated About page. Enabling creates a starter bilingual custom page if
   * none exists yet; disabling restores the built-in page while preserving the custom draft.
   */
  setAboutMode: adminProcedure
    .input(
      z.object({
        useCustom: z.boolean(),
        expectedUseCustom: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        const liveActor = await lockActiveHomeAdmin(tx, ctx.session.user.id);
        await lockEntity(tx, "home:page-slugs");
        const actorName =
          liveActor.name ?? liveActor.username ?? ctx.session.user.name;
        if (input.expectedUseCustom !== undefined) {
          const [toggleRow, existingPage] = await Promise.all([
            tx.homeContent.findUnique({
              where: {
                key_locale: {
                  key: ABOUT_CUSTOM_MODE_KEY,
                  locale: GLOBAL_LOCALE,
                },
              },
              select: { value: true },
            }),
            tx.customPage.findUnique({
              where: { slug: ABOUT_PAGE_SLUG },
              select: { id: true },
            }),
          ]);
          const currentUseCustom = toggleRow?.value === "true" && !!existingPage;
          if (currentUseCustom !== input.expectedUseCustom) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "The About page mode changed. Reload before saving.",
            });
          }
        }
        if (!input.useCustom) {
          await tx.homeContent.deleteMany({
            where: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
          });
          return {
            ok: true,
            useCustom: false,
            pageId: null as string | null,
            created: false,
          };
        }

        let page = await tx.customPage.findUnique({
          where: { slug: ABOUT_PAGE_SLUG },
          select: { id: true },
        });
        let created = false;
        if (!page) {
          const conflictingSection = await tx.landingSection.findFirst({
            where: { slug: ABOUT_PAGE_SLUG },
            select: { id: true },
          });
          if (conflictingSection) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                'A landing section already uses the "about" page address. Rename that section address first.',
            });
          }
          page = await tx.customPage.create({
            data: {
              slug: ABOUT_PAGE_SLUG,
              title: buildStarterAboutTitle(),
              published: true,
              showInNav: false,
              navOrder: 0,
              createdByName: actorName,
            },
            select: { id: true },
          });
          await tx.pageLayout.create({
            data: {
              ownerKey: pageOwnerKey(page.id),
              blocks: buildStarterAboutBlocks(),
              updatedByName: actorName,
            },
          });
          created = true;
        }
        await tx.homeContent.upsert({
          where: {
            key_locale: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
          },
          update: { value: "true", updatedByName: actorName },
          create: {
            key: ABOUT_CUSTOM_MODE_KEY,
            locale: GLOBAL_LOCALE,
            value: "true",
            updatedByName: actorName,
          },
        });
        return { ok: true, useCustom: true, pageId: page.id, created };
      }),
    ),

  /** Delete a page and its block layout. */
  deletePage: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      withTranslationWrite(
        ctx.db,
        async (tx) => {
          // Canonical lock order: username-namespace -> translation:destinations
          // -> User FOR SHARE -> home:page-slugs -> home:layout:page:<id>.
          await lockEntity(tx, "home:page-slugs");
          await lockEntity(tx, `home:layout:${pageOwnerKey(input.id)}`);
          const page = await tx.customPage.findUnique({
            where: { id: input.id },
            select: { slug: true },
          });
          await tx.pageLayout.deleteMany({
            where: { ownerKey: pageOwnerKey(input.id) },
          });
          await tx.customPage.delete({ where: { id: input.id } });
          if (page?.slug === ABOUT_PAGE_SLUG) {
            await tx.homeContent.deleteMany({
              where: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
            });
          }
          return { ok: true };
        },
        { id: ctx.session.user.id, allowedRoles: HOME_ADMIN_ROLES },
      ),
    ),
});
