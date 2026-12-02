import { z } from "zod";
import { TRPCError } from "@trpc/server";
import type { Role } from "../../generated/prisma";
import { fingerprint } from "./approvals";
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
    await lockEntity(tx, "translation:destinations");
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
        !!liveActor &&
        !liveActor.suspendedAt &&
        !liveActor.mergedIntoId &&
        !liveActor.recoveryVoidedAt &&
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

/** Snapshot only the text that can be overwritten. Parent existence detects deletion;
 * the full page-title map matters because that mutation writes the whole JSON value. */
async function destination(
  db: TransactionDb,
  operation: string,
  payload: unknown,
) {
  const fields = z.record(z.string(), z.unknown()).parse(payload);
  const locale = z.string().parse(fields.locale);
  switch (operation) {
    case "localization.setString": {
      const key = z.string().parse(fields.key);
      return {
        language: isLocale(locale)
          ? "builtin"
          : await db.language.findUnique({
              where: { code: locale },
              select: { code: true, createdAt: true },
            }),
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
      return db.homeContent.findUnique({
        where: { key_locale: { key, locale: storageLocale(key, locale) } },
      });
    }
    case "home.setNewsTranslation": {
      const postId = z.string().parse(fields.postId);
      return {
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
      return db.customPage.findUnique({
        where: { id: z.string().parse(fields.id) },
        select: { id: true, title: true },
      });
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
  if (operation === "localization.setString")
    await requireTranslationLocale(
      db,
      z.object({ locale: z.string() }).parse(payload).locale,
    );
  return {
    version: 1 as const,
    fingerprint: fingerprint(await destination(db, operation, payload)),
  };
}

/** A deleted page has no current text to reload. Keep its draft rejectable. */
async function assertPageTitleTranslationTarget(
  db: TransactionDb,
  operation: string,
  payload: unknown,
) {
  if (
    operation === "home.setPageTitle" &&
    (await destination(db, operation, payload)) === null
  )
    throw new TRPCError({
      code: "CONFLICT",
      message: TRANSLATION_PAGE_MISSING,
    });
}

/** Coordinator requests stop before the draft resolver. Check this narrow case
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
      if (draft.operation === "localization.setString") {
        const payload = z
          .object({ locale: z.string(), key: z.string(), value: z.string() })
          .safeParse(draft.payload);
        if (!payload.success)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "This stored translation is invalid. Reject it and submit a corrected draft.",
            cause: payload.error,
          });
        const locale = await requireTranslationLocale(tx, payload.data.locale);
        validateInterfaceMessage(locale, payload.data.key, payload.data.value);
      }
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
  const current = fingerprint(await destination(db, operation, payload));
  if (current !== baseline.data.fingerprint)
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "The destination text changed after this draft was submitted. Reject this draft, reload the current text, and submit a new draft.",
    });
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
