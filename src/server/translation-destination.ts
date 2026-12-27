import { z } from "zod";
import { TRPCError } from "@trpc/server";
import type { Role } from "../../generated/prisma";
import { fingerprint } from "./approvals/fingerprint";
import { isActiveAccountState } from "./auth/active-account";
import { TRANSLATION_DESTINATIONS_LOCK } from "./lock-keys";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "./transactions";
import { lockUsernameNamespace } from "./auth/username-namespace";
import { isHomeFieldKey, storageLocale } from "./home/content";
import { isLocale } from "~/i18n/config";
import { TRANSLATION_PAGE_MISSING } from "~/lib/translation-review-errors";
import { validateInterfaceMessage } from "./i18n/interface-message-validation";

export const TRANSLATION_BASELINE = "_destinationBaseline";
const baselineSchema = z.object({
  version: z.literal(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Writes require a real target language; read-only catalog fallback is not a write destination. */
export async function requireTranslationLocale(
  db: TransactionDb,
  locale: string,
) {
  if (
    !isLocale(locale) &&
    !(await db.language.findUnique({ where: { code: locale } }))
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This language is no longer available. Reload and choose an existing language.",
    });
  return locale;
}

export type TranslationWriteActor = {
  id: string;
  name: string | null;
  username: string | null;
  role: Role;
  canTranslate: boolean;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
};

/** Translation writes are infrequent. One lock covers absent rows, parent deletion and
 * locale deletion as well as all five text targets, including approval replay. */
export function withTranslationWrite<T>(
  db: DomainDb,
  work: (
    tx: TransactionDb,
    liveActor?: TranslationWriteActor,
  ) => Promise<T>,
  actor?: {
    id: string;
    allowedRoles?: readonly string[];
    allowTranslator?: boolean;
  },
  beforeDestinations?: (tx: TransactionDb) => Promise<unknown>,
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    if (beforeDestinations) {
      await beforeDestinations(tx);
    }
    await lockEntity(tx, TRANSLATION_DESTINATIONS_LOCK);
    let verifiedActor: TranslationWriteActor | undefined;
    if (actor) {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`;
      const liveActor = await tx.user.findUnique({
        where: { id: actor.id },
        select: {
          id: true,
          name: true,
          username: true,
          role: true,
          canTranslate: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
      const allowedRoles = actor.allowedRoles ?? ["HEAD", "ADMIN"];
      const authorized =
        isActiveAccountState(liveActor) &&
        (allowedRoles.includes(liveActor.role) ||
          (Boolean(actor.allowTranslator) &&
            liveActor.canTranslate &&
            liveActor.role !== "VIEWER"));
      if (!authorized) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            allowedRoles.length === 0 && actor.allowTranslator
              ? "Translation access required."
              : "Administrator access required.",
        });
      }
      verifiedActor = liveActor;
    }
    return work(tx, verifiedActor);
  });
}

async function destinationLanguage(db: TransactionDb, locale: string) {
  return isLocale(locale)
    ? "builtin"
    : await db.language.findUnique({
        where: { code: locale },
        select: { code: true, createdAt: true },
      });
}

/** Snapshot only the text that can be overwritten. Parent and custom-language existence detect
 * deletion (or recreate with a fresh timestamp); the full page-title map matters because that
 * mutation writes the whole JSON value. */
async function destination(
  db: TransactionDb,
  operation: string,
  payload: unknown,
) {
  const fields = z.record(z.string(), z.unknown()).parse(payload);
  const locale = z.string().parse(fields.locale);
  const language = await destinationLanguage(db, locale);
  switch (operation) {
    case "localization.setString": {
      const key = z.string().parse(fields.key);
      return {
        language,
        value: await db.messageOverride.findUnique({
          where: { locale_key: { locale, key } },
        }),
      };
    }
    case "home.setContent": {
      const key = z.string().parse(fields.key);
      if (!isHomeFieldKey(key))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Unknown content key.",
        });
      return {
        language,
        value: await db.homeContent.findUnique({
          where: { key_locale: { key, locale: storageLocale(key, locale) } },
        }),
      };
    }
    case "home.setNewsTranslation": {
      const postId = z.string().parse(fields.postId);
      return {
        language,
        parent: await db.newsPost.findUnique({
          where: { id: postId },
          select: { id: true },
        }),
        value: await db.newsTranslation.findUnique({
          where: { postId_locale: { postId, locale } },
        }),
      };
    }
    case "home.setSectionTranslation": {
      const sectionId = z.string().parse(fields.sectionId);
      return {
        language,
        parent: await db.landingSection.findUnique({
          where: { id: sectionId },
          select: { id: true },
        }),
        value: await db.landingSectionTranslation.findUnique({
          where: { sectionId_locale: { sectionId, locale } },
        }),
      };
    }
    case "home.setPageTitle":
      return {
        language,
        page: await db.customPage.findUnique({
          where: { id: z.string().parse(fields.id) },
          select: { id: true, title: true },
        }),
      };
    default:
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Unknown translation target.",
      });
  }
}

export async function translationBaseline(
  db: TransactionDb,
  operation: string,
  payload: unknown,
) {
  await requireTranslationLocale(
    db,
    z.object({ locale: z.string() }).parse(payload).locale,
  );
  return {
    version: 1 as const,
    fingerprint: fingerprint(await destination(db, operation, payload)),
  };
}

/** Validate the stored locale (and ICU/key rules for UI strings) before approving any draft. */
export async function assertTranslationDraftLocaleAndContent(
  db: TransactionDb,
  operation: string,
  payload: unknown,
) {
  if (operation === "localization.setString") {
    const parsed = z
      .object({ locale: z.string(), key: z.string(), value: z.string() })
      .safeParse(payload);
    if (!parsed.success)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "This stored translation is invalid. Reject it and submit a corrected draft.",
        cause: parsed.error,
      });
    const locale = await requireTranslationLocale(db, parsed.data.locale);
    validateInterfaceMessage(locale, parsed.data.key, parsed.data.value);
    return;
  }
  if (
    operation === "home.setContent" ||
    operation === "home.setNewsTranslation" ||
    operation === "home.setSectionTranslation" ||
    operation === "home.setPageTitle"
  ) {
    const parsed = z.object({ locale: z.string() }).safeParse(payload);
    if (!parsed.success)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "This stored translation is invalid. Reject it and submit a corrected draft.",
        cause: parsed.error,
      });
    await requireTranslationLocale(db, parsed.data.locale);
  }
}

/** A deleted page has no current text to reload. Keep its draft rejectable. */
async function assertPageTitleTranslationTarget(
  db: TransactionDb,
  operation: string,
  payload: unknown,
) {
  if (operation !== "home.setPageTitle") return;
  const fields = z.record(z.string(), z.unknown()).parse(payload);
  const page = await db.customPage.findUnique({
    where: { id: z.string().parse(fields.id) },
    select: { id: true },
  });
  if (!page)
    throw new TRPCError({
      code: "CONFLICT",
      message: TRANSLATION_PAGE_MISSING,
    });
}

/** Reject drafts whose parent NewsPost or LandingSection no longer exists so review
 * fails cleanly with CONFLICT instead of crashing with P2003 during publication. */
async function assertParentRecordTranslationTarget(
  db: TransactionDb,
  operation: string,
  payload: unknown,
) {
  if (
    operation !== "home.setNewsTranslation" &&
    operation !== "home.setSectionTranslation"
  ) {
    return;
  }
  const fields = z.record(z.string(), z.unknown()).safeParse(payload);
  if (!fields.success) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This stored translation is invalid. Reject it and submit a corrected draft.",
      cause: fields.error,
    });
  }
  if (operation === "home.setNewsTranslation") {
    const postId = fields.data.postId;
    if (typeof postId !== "string") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "This stored translation is invalid. Reject it and submit a corrected draft.",
      });
    }
    const post = await db.newsPost.findUnique({
      where: { id: postId },
      select: { id: true },
    });
    if (!post) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The news post no longer exists. Reject this translation draft.",
      });
    }
    return;
  }
  const sectionId = fields.data.sectionId;
  if (typeof sectionId !== "string") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This stored translation is invalid. Reject it and submit a corrected draft.",
    });
  }
  const section = await db.landingSection.findUnique({
    where: { id: sectionId },
    select: { id: true },
  });
  if (!section) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "The landing section no longer exists. Reject this translation draft.",
    });
  }
}

/** Coordinator requests stop before the draft resolver. Check missing targets
 * at admission and before replay fingerprints, under the publication/deletion lock.
 * Rejections and other destinations retain their existing queue semantics. */
export async function assertTranslationReviewTarget(
  db: DomainDb,
  operation: string,
  input: unknown,
) {
  if (
    operation !== "translationReview.decide" ||
    !input ||
    typeof input !== "object" ||
    !("approve" in input) ||
    input.approve !== true
  )
    return;
  const { id } = z.object({ id: z.string() }).parse(input);
  await withTranslationWrite(db, async (tx) => {
    await lockEntity(tx, `translation:${id}`);
    const draft = await tx.translationDraft.findUnique({ where: { id } });
    if (draft?.state === "PENDING") {
      await assertPageTitleTranslationTarget(tx, draft.operation, draft.payload);
      await assertParentRecordTranslationTarget(
        tx,
        draft.operation,
        draft.payload,
      );
      await assertTranslationDraftLocaleAndContent(
        tx,
        draft.operation,
        draft.payload,
      );
    }
  });
}

/** Legacy drafts retain their evidence. Never invent a current baseline for an old proposal. */
export async function assertTranslationCurrent(
  db: TransactionDb,
  operation: string,
  payload: unknown,
) {
  const fields = z.record(z.string(), z.unknown()).parse(payload);
  await assertPageTitleTranslationTarget(db, operation, payload);
  const baseline = baselineSchema.safeParse(fields[TRANSLATION_BASELINE]);
  if (!baseline.success)
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "This older draft has no saved destination version. Reject it, reload the current text, and submit a new draft.",
    });
  // Missing languages are stale destinations during review, rather than new-input errors.
  const currentDestination = await destination(db, operation, payload);
  const current = fingerprint(currentDestination);
  if (current !== baseline.data.fingerprint)
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "The destination text changed after this draft was submitted. Reject this draft, reload the current text, and submit a new draft.",
    });
  if (
    operation === "home.setNewsTranslation" &&
    !("parent" in currentDestination && currentDestination.parent)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "The news post no longer exists. Reject this translation draft.",
    });
  }
  if (
    operation === "home.setSectionTranslation" &&
    !("parent" in currentDestination && currentDestination.parent)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "The landing section no longer exists. Reject this translation draft.",
    });
  }
}

/** Fingerprints are internal concurrency evidence, not content displayed in the review UI. */
export function visibleTranslationPayload(payload: unknown) {
  const fields = z.record(z.string(), z.unknown()).parse(payload);
  const { [TRANSLATION_BASELINE]: baseline, ...visible } = fields;
  return {
    payload: visible,
    needsResubmission: !baselineSchema.safeParse(baseline).success,
  };
}
