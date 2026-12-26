import "server-only";

import type { Session } from "next-auth";
import type { z } from "zod";
import type {
  TranslationIntentEnvelope,
  translationBusinessInputs,
} from "~/lib/translation-intent";
import { deferUntilCommit, translationPublicationScope } from "~/server/db-scope";
import { validateInterfaceMessage } from "~/server/i18n/interface-message-validation";
import { invalidateMessageOverridesCache } from "~/server/i18n/message-overrides-cache";
import type { DomainDb } from "~/server/transactions";
import { requireTranslationLocale } from "~/server/translation-destination";
import { proposeTranslation } from "~/server/translation-drafts";
import { dispatchTranslationWrite } from "~/server/translation-intents";

export type LocalizationSetStringInput = z.output<
  (typeof translationBusinessInputs)["localization.setString"]
>;

/** Set (or, when blank / equal to the bundled value, clear) the override for one UI key. */
export async function applyLocalizationStringWrite(options: {
  db: DomainDb;
  session: Session;
  input: LocalizationSetStringInput;
  intent?: TranslationIntentEnvelope;
}) {
  const { db, session, input, intent } = options;
  const published: { locale: string | null } = { locale: null };
  const result = await dispatchTranslationWrite({
    db,
    session,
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
}
