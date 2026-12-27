import { TRPCError } from "@trpc/server";
import { programDayStart } from "~/lib/program-time";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { HOME_FIELDS, storageLocale } from "~/server/home/content";
import { landingDefault } from "~/server/home/defaults";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";
import { withTranslationWrite } from "~/server/translation-destination";
import { HOME_ADMIN_ROLES, lockActiveHomeAdmin } from "./manage-images";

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

/** Every landing slot for a locale: its bundled default + the current override (if any). */
export async function listHomeContent(db: DomainDb, locale: string) {
  const rows = await db.homeContent.findMany({
    where: { locale: { in: Array.from(new Set([locale, "en"])) } },
    select: { key: true, locale: true, value: true },
  });
  return HOME_FIELDS.map((field) => {
    const want = storageLocale(field.key, locale);
    const override =
      rows.find((r) => r.key === field.key && r.locale === want)?.value ?? null;
    return {
      key: field.key,
      kind: field.kind,
      global: Boolean(field.global),
      hasAppTitle: Boolean(field.hasAppTitle),
      default:
        field.kind === "image" ? null : landingDefault(locale, field.key),
      override,
    };
  });
}

/** All posts (any status) with their translations, for the admin list. */
export async function listHomeNews(db: DomainDb) {
  return db.newsPost.findMany({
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
}

/** Create a draft post with its required English translation. */
export function createHomeNews(
  db: DomainDb,
  actor: { id: string; name?: string | null },
  input: { title: string; body: string },
) {
  return withTranslationWrite(
    db,
    async (tx, liveActor) => {
      const actorName =
        liveActor?.name ?? liveActor?.username ?? actor.name;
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
    { id: actor.id, allowedRoles: HOME_ADMIN_ROLES },
  );
}

/** Update lifecycle / ordering / date. Publishing stamps the date if not already set. */
export function updateHomeNews(
  db: DomainDb,
  actorUserId: string,
  input: {
    id: string;
    status?: "DRAFT" | "PUBLISHED" | "ARCHIVED";
    pinned?: boolean;
    publishedAt?: string | null;
    expectedUpdatedAt?: Date;
  },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockActiveHomeAdmin(tx, actorUserId);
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
  });
}

/** Remove a translation. The `en` fallback can't be removed. */
export function removeHomeNewsTranslation(
  db: DomainDb,
  actorUserId: string,
  input: { postId: string; locale: string },
) {
  return withTranslationWrite(
    db,
    async (tx) => {
      if (input.locale === "en") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The English version is the fallback and can't be removed.",
        });
      }
      await tx.newsTranslation.deleteMany({
        where: { postId: input.postId, locale: input.locale },
      });
      return { ok: true };
    },
    { id: actorUserId, allowedRoles: HOME_ADMIN_ROLES },
  );
}

/** Hard-delete a post (and its translations). Archiving via updateNews is the reversible default. */
export function deleteHomeNews(
  db: DomainDb,
  actorUserId: string,
  id: string,
) {
  return withTranslationWrite(
    db,
    async (tx) => {
      await lockEntity(tx, `home:news:${id}`);
      const existing = await tx.newsPost.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "News post not found.",
        });
      }
      await tx.newsPost.delete({ where: { id } });
      return { ok: true };
    },
    { id: actorUserId, allowedRoles: HOME_ADMIN_ROLES },
  );
}
