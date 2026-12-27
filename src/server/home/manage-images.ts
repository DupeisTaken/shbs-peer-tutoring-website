import { TRPCError } from "@trpc/server";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { staleConflict } from "~/server/concurrency";
import { approvalScope, databaseScope, deferUntilCommit } from "~/server/db-scope";
import { invalidateHomeImageCache } from "~/server/home/image-cache";
import { POLICY_SLUGS, lockPolicy } from "~/server/policy-acceptance";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { withTranslationWrite } from "~/server/translation-destination";

export const HOME_ADMIN_ROLES = ["HEAD", "ADMIN"] as const;

const DRAFT_BASELINE_KEYS = new Set(["_destinationBaseline"]);

/**
 * Re-verify live HEAD/ADMIN authority under `User FOR SHARE` after acquiring
 * `identity:username-namespace`, preventing TOCTOU commits by concurrently
 * demoted, suspended, merged, or recovery-voided actors.
 */
export async function lockActiveHomeAdmin(tx: TransactionDb, userId: string) {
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

/** Uploaded images (metadata only — bytes are served from /api/images/[id]). */
export async function listHomeImages(db: DomainDb) {
  const rows = await db.homeImage.findMany({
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
}

export function setHomeImageAlt(
  db: DomainDb,
  actorUserId: string,
  input: { id: string; alt: string; expectedAlt?: string | null },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockActiveHomeAdmin(tx, actorUserId);
    await lockEntity(tx, "home:images");
    const current = await tx.homeImage.findUnique({
      where: { id: input.id },
      select: { alt: true },
    });
    if (input.expectedAlt !== undefined) {
      if (!current || (current.alt ?? null) !== input.expectedAlt) {
        staleConflict();
      }
    } else if (!current) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Image not found.",
      });
    }
    await tx.homeImage.update({
      where: { id: input.id },
      data: { alt: input.alt.trim() || null },
    });
    return { ok: true };
  });
}

export async function deleteHomeImage(
  db: DomainDb,
  actorUserId: string,
  id: string,
) {
  const currentApprovalId = approvalScope.getStore();
  await withTranslationWrite(
    db,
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
        where: { id },
        select: { id: true },
      });
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Image not found.",
        });
      }

      const encodedId = encodeURIComponent(id);
      const valueWhere =
        encodedId === id
          ? { value: { contains: id } }
          : {
              OR: [
                { value: { contains: id } },
                { value: { contains: encodedId } },
              ],
            };
      const bodyWhere =
        encodedId === id
          ? { body: { contains: id } }
          : {
              OR: [
                { body: { contains: id } },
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
          homeContentReferencesImage(row.key, row.value, id),
        ) ||
        newsRows.some((row) => textReferencesImageUrl(row.body, id)) ||
        sectionRows.some((row) => textReferencesImageUrl(row.body, id)) ||
        policyRows.some((row) => textReferencesImageUrl(row.body, id)) ||
        layouts.some((row) => jsonReferencesImage(row.blocks, id))
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This image is used by website content. Replace its references before deleting it.",
        });
      }

      if (
        pendingDrafts.some((draft) =>
          translationDraftReferencesImage(draft.operation, draft.payload, id),
        ) ||
        pendingApprovals.some((request) =>
          approvalRequestReferencesImage(
            request.operation,
            request.payload,
            id,
          ),
        )
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This image is referenced by a pending translation draft or approval request. Resolve those pending changes before deleting it.",
        });
      }

      await tx.homeImage.delete({ where: { id } });
    },
    { id: actorUserId, allowedRoles: HOME_ADMIN_ROLES },
  );

  const deferred = deferUntilCommit(async () => {
    invalidateHomeImageCache(id);
  });
  if (!deferred && "$transaction" in db && !databaseScope.getStore()) {
    invalidateHomeImageCache(id);
  }
  return { ok: true };
}
