import { TRPCError } from "@trpc/server";
import superjson from "superjson";
import { z } from "zod";
import { ABOUT_CUSTOM_MODE_KEY, ABOUT_PAGE_SLUG } from "~/lib/about-constants";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { staleConflict } from "~/server/concurrency";
import { pageOwnerKey } from "~/server/home/pages";
import { lockEntity } from "~/server/transactions";
import type { Prisma } from "../../../../generated/prisma";
import {
  assertExpectedOrderIds,
  toTimestampMs,
  type ProposalEvidenceOptions,
  type TargetCaptureContext,
} from "./shared";

export async function guardContentTranslationsTarget(
  ctx: TargetCaptureContext,
): Promise<void> {
  const { client, operation, fields, evidence } = ctx;

  if (
    operation === "home.setImageAlt" &&
    typeof fields.id === "string" &&
    fields.expectedAlt !== undefined
  ) {
    await lockUsernameNamespace(client);
    await lockEntity(client, "home:images");
    const expectedAlt = z.string().nullable().parse(fields.expectedAlt);
    const current = await client.homeImage.findUnique({
      where: { id: fields.id },
      select: { alt: true },
    });
    if (!current || (current.alt ?? null) !== expectedAlt) {
      staleConflict();
    }
    return;
  }

  if (operation === "home.reorderSections") {
    await lockEntity(client, "home:sections");
    const rows = await client.landingSection.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    assertExpectedOrderIds(
      rows.map((row) => row.id),
      fields.expectedIds,
      fields.ids,
      "Landing sections changed. Reload before reordering.",
    );
    return;
  }

  if (operation === "home.reorderPages") {
    await lockUsernameNamespace(client);
    await lockEntity(client, "home:page-slugs");
    const rows = await client.customPage.findMany({
      orderBy: [{ navOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    assertExpectedOrderIds(
      rows.map((row) => row.id),
      fields.expectedIds,
      fields.ids,
      "Custom pages changed. Reload before reordering.",
    );
    return;
  }

  if (operation === "home.updateNews") {
    const id = z.string().parse(fields.id);
    await lockUsernameNamespace(client);
    await lockEntity(client, `home:news:${id}`);
    const existing = await client.newsPost.findUnique({
      where: { id },
      select: { updatedAt: true },
    });
    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      if (toTimestampMs(existing.updatedAt) !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This news post changed. Reload before saving.",
        });
      }
    }
    return;
  }

  if (operation === "home.updateSection") {
    const id = z.string().parse(fields.id);
    await lockUsernameNamespace(client);
    await lockEntity(client, "home:page-slugs");
    const existing = await client.landingSection.findUnique({
      where: { id },
      select: { updatedAt: true },
    });
    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      if (toTimestampMs(existing.updatedAt) !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This landing section changed. Reload before saving.",
        });
      }
    }
    if (typeof fields.slug === "string" && fields.slug.trim()) {
      const { isReservedPageSlug, reservedPageSlugMessage } =
        await import("~/server/home/slugs");
      if (isReservedPageSlug(fields.slug)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: reservedPageSlugMessage(fields.slug),
        });
      }
    }
    return;
  }

  if (operation === "home.updatePage") {
    const id = z.string().parse(fields.id);
    await lockUsernameNamespace(client);
    await lockEntity(client, "home:page-slugs");
    const existing = await client.customPage.findUnique({
      where: { id },
      select: { slug: true, updatedAt: true },
    });
    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      if (toTimestampMs(existing.updatedAt) !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This custom page changed. Reload before saving.",
        });
      }
    }
    if (typeof fields.slug === "string" && fields.slug.trim()) {
      const { isReservedPageSlug, reservedPageSlugMessage } =
        await import("~/server/home/slugs");
      if (
        isReservedPageSlug(fields.slug, {
          allowAboutSlug: existing.slug === ABOUT_PAGE_SLUG,
        })
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: reservedPageSlugMessage(fields.slug),
        });
      }
    }
    return;
  }

  if (operation === "home.setAboutMode") {
    await lockUsernameNamespace(client);
    await lockEntity(client, "home:page-slugs");
    if (typeof fields.expectedUseCustom === "boolean") {
      const { ABOUT_CUSTOM_MODE_KEY: aboutKey, ABOUT_PAGE_SLUG: aboutSlug } =
        await import("~/lib/about-content");
      const { GLOBAL_LOCALE } = await import("~/server/home/content");
      const [toggleRow, existingPage] = await Promise.all([
        client.homeContent.findUnique({
          where: {
            key_locale: { key: aboutKey, locale: GLOBAL_LOCALE },
          },
          select: { value: true },
        }),
        client.customPage.findUnique({
          where: { slug: aboutSlug },
          select: { id: true },
        }),
      ]);
      const currentUseCustom = toggleRow?.value === "true" && !!existingPage;
      if (currentUseCustom !== fields.expectedUseCustom) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "The About page mode changed. Reload before saving.",
        });
      }
    }
    return;
  }

  if (operation === "i18n.setLanguageEnabled") {
    const code = z.string().parse(fields.code);
    const {
      DEFAULT_LOCALE,
      isDefaultEnabledLocale,
      isLocale,
      isValidIntlLocale,
    } = await import("~/i18n/config");
    if (code === DEFAULT_LOCALE && fields.enabled === false) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "English is the required fallback and can't be hidden.",
      });
    }
    if (fields.enabled === true && !isValidIntlLocale(code)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "This language code is not a valid locale and can't be enabled.",
      });
    }
    if (!evidence.prelockedScope) {
      await lockUsernameNamespace(client);
      await lockEntity(client, "translation:destinations");
    }
    await lockEntity(client, "i18n:languages");
    const existing = await client.language.findUnique({ where: { code } });
    if (!existing && !isLocale(code)) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Language not found.",
      });
    }
    if (typeof fields.expectedEnabled === "boolean") {
      const currentEnabled = existing?.enabled ?? isDefaultEnabledLocale(code);
      if (currentEnabled !== fields.expectedEnabled) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Language visibility changed. Reload and try again.",
        });
      }
    }
    return;
  }

  if (operation === "i18n.deleteLanguage") {
    if (!evidence.prelockedScope) {
      await lockUsernameNamespace(client);
      await lockEntity(client, "translation:destinations");
    }
    await lockEntity(client, "i18n:languages");
    const code = z.string().parse(fields.code);
    const { isLocale } = await import("~/i18n/config");
    if (isLocale(code)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Built-in languages can't be removed.",
      });
    }
    const existing = await client.language.findUnique({ where: { code } });
    if (!existing) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Language not found.",
      });
    }
    return;
  }

  if (operation === "i18n.reorderLanguages") {
    if (!evidence.prelockedScope) {
      await lockUsernameNamespace(client);
      await lockEntity(client, "translation:destinations");
    }
    await lockEntity(client, "i18n:languages");
    const { mergeLanguages } = await import("~/server/i18n/languages");
    const storedRows = await client.language.findMany({
      orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
    });
    const currentCodes = mergeLanguages(storedRows, {
      includeDisabled: true,
    }).map((row) => row.code);
    assertExpectedOrderIds(
      currentCodes,
      fields.expectedCodes,
      fields.codes,
      "Languages changed. Reload before reordering.",
    );
  }
}

export async function captureContentTranslationsTargets(
  ctx: TargetCaptureContext,
  targets: Record<string, unknown>,
  resolveNestedTargets: (
    operation: string,
    payload: unknown,
    evidence: ProposalEvidenceOptions,
  ) => Promise<Record<string, Prisma.InputJsonValue>>,
): Promise<void> {
  const { client, operation, primary, fields, evidence } = ctx;

  if (primary === "Language") {
    targets.languages = await client.language.findMany({
      orderBy: { code: "asc" },
    });
    return;
  }

  // Review the content a translation decision will publish, including its live destination.
  if (primary === "TranslationDraft") {
    const draftId = z.string().parse(fields.id);
    if (operation === "translationReview.decide") {
      if (!evidence.prelockedScope) {
        await lockUsernameNamespace(client);
        await lockEntity(client, "translation:destinations");
      }
      await lockEntity(client, `translation:${draftId}`);
    }
    const draft = await client.translationDraft.findUnique({
      where: { id: draftId },
    });
    if (
      operation === "translationReview.decide" &&
      fields.expectedUpdatedAt !== undefined
    ) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      if (
        draft?.state !== "PENDING" ||
        toTimestampMs(draft.updatedAt) !== expectedTime
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This draft changed or was already reviewed.",
        });
      }
    }
    if (draft)
      targets.destination = await resolveNestedTargets(
        draft.operation,
        superjson.serialize(draft.payload),
        { prelockedScope: evidence.prelockedScope },
      );
    return;
  }

  // Content editors identify rows by compound keys; include missing rows as empty evidence.
  if (primary === "HomeContent") {
    targets.content = await client.homeContent.findMany({
      where: {
        key:
          operation === "home.setAboutMode"
            ? "about.useCustom"
            : z.string().parse(fields.key),
      },
      orderBy: { locale: "asc" },
    });
    return;
  }

  if (primary === "MessageOverride") {
    targets.translation = await client.messageOverride.findMany({
      where: {
        key: z.string().parse(fields.key),
        locale: z.string().parse(fields.locale),
      },
      orderBy: { id: "asc" },
    });
    return;
  }

  if (primary === "PolicyDocument") {
    const slug = z.string().parse(fields.slug);
    const locale = z.string().parse(fields.locale);
    if (
      operation === "admin.upsertPolicy" ||
      operation === "admin.deletePolicyLocale"
    ) {
      await lockEntity(client, `policy:${slug}`);
    }
    if (operation === "admin.upsertPolicy") {
      const { requireTranslationLocale } =
        await import("~/server/translation-destination");
      await requireTranslationLocale(client, locale);
    }
    const policyRows = await client.policyDocument.findMany({
      where: { slug, locale },
      orderBy: { id: "asc" },
    });
    if (
      (operation === "admin.upsertPolicy" ||
        operation === "admin.deletePolicyLocale") &&
      fields.expectedUpdatedAt !== undefined
    ) {
      const expectedTime =
        fields.expectedUpdatedAt === null
          ? null
          : z.coerce.date().parse(fields.expectedUpdatedAt).getTime();
      const existing = policyRows[0];
      const liveTime =
        existing?.updatedAt instanceof Date
          ? existing.updatedAt.getTime()
          : existing?.updatedAt
            ? new Date(String(existing.updatedAt)).getTime()
            : null;
      if (liveTime !== expectedTime) staleConflict();
    }
    targets.policy = policyRows;
    return;
  }

  if (primary === "PageLayout") {
    const ownerKey = z.string().parse(fields.owner);
    if (operation === "home.setLayout") {
      if (!evidence.prelockedScope) {
        await lockUsernameNamespace(client);
        await lockEntity(client, "translation:destinations");
      }
      await lockEntity(client, "home:images");
      await lockEntity(client, `home:layout:${ownerKey}`);
    }
    const layoutRows = await client.pageLayout.findMany({
      where: { ownerKey },
    });
    if (
      operation === "home.setLayout" &&
      fields.expectedUpdatedAt !== undefined
    ) {
      const expectedTime =
        fields.expectedUpdatedAt === null
          ? null
          : z.coerce.date().parse(fields.expectedUpdatedAt).getTime();
      const existing = layoutRows[0];
      const liveTime = existing ? toTimestampMs(existing.updatedAt) : null;
      if (liveTime !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "The page layout changed. Reload before saving.",
        });
      }
    }
    targets.layout = layoutRows;
    return;
  }

  if (operation === "home.deletePage" && typeof fields.id === "string") {
    targets.layout = await client.pageLayout.findMany({
      where: { ownerKey: pageOwnerKey(fields.id) },
    });
    const page =
      typeof client.customPage?.findUnique === "function"
        ? await client.customPage.findUnique({
            where: { id: fields.id },
            select: { slug: true },
          })
        : null;
    if (page?.slug === ABOUT_PAGE_SLUG) {
      targets.content = await client.homeContent.findMany({
        where: { key: ABOUT_CUSTOM_MODE_KEY },
        orderBy: { locale: "asc" },
      });
    }
  }
}
