import "server-only";

import { TRPCError } from "@trpc/server";
import type { Session } from "next-auth";
import type { z } from "zod";
import type {
  TranslationIntentEnvelope,
  translationBusinessInputs,
} from "~/lib/translation-intent";
import { isHomeFieldKey, storageLocale } from "~/server/home/content";
import { landingDefault } from "~/server/home/defaults";
import type { DomainDb } from "~/server/transactions";
import { requireTranslationLocale } from "~/server/translation-destination";
import { proposeTranslation } from "~/server/translation-drafts";
import { dispatchTranslationWrite } from "~/server/translation-intents";

export type HomeSetContentInput = z.output<
  (typeof translationBusinessInputs)["home.setContent"]
>;
export type HomeSetNewsTranslationInput = z.output<
  (typeof translationBusinessInputs)["home.setNewsTranslation"]
>;
export type HomeSetSectionTranslationInput = z.output<
  (typeof translationBusinessInputs)["home.setSectionTranslation"]
>;
export type HomeSetPageTitleInput = z.output<
  (typeof translationBusinessInputs)["home.setPageTitle"]
>;

/** Set a landing content override; blank or default-matching text clears it. */
export function applyHomeContentTranslation(options: {
  db: DomainDb;
  session: Session;
  input: HomeSetContentInput;
  intent?: TranslationIntentEnvelope;
}) {
  const { db, session, input, intent } = options;
  return dispatchTranslationWrite({
    db,
    session,
    operation: "home.setContent",
    intent,
    business: input,
    work: async (tx, actorSession) => {
      const targetLocale = await requireTranslationLocale(tx, input.locale);
      if (!isHomeFieldKey(input.key)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Unknown content key.",
        });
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
}

/** Add or edit one locale's news post title + body. */
export function applyHomeNewsTranslation(options: {
  db: DomainDb;
  session: Session;
  input: HomeSetNewsTranslationInput;
  intent?: TranslationIntentEnvelope;
}) {
  const { db, session, input, intent } = options;
  return dispatchTranslationWrite({
    db,
    session,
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
}

/** Add or edit one locale's landing section title + body. */
export function applyHomeSectionTranslation(options: {
  db: DomainDb;
  session: Session;
  input: HomeSetSectionTranslationInput;
  intent?: TranslationIntentEnvelope;
}) {
  const { db, session, input, intent } = options;
  return dispatchTranslationWrite({
    db,
    session,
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
}

/** Set one locale of a custom page's title (blank clears it; en is the fallback). */
export function applyHomePageTitleTranslation(options: {
  db: DomainDb;
  session: Session;
  input: HomeSetPageTitleInput;
  intent?: TranslationIntentEnvelope;
}) {
  const { db, session, input, intent } = options;
  return dispatchTranslationWrite({
    db,
    session,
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
}
