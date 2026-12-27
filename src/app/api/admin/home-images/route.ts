import { type NextRequest, NextResponse } from "next/server";

import { trustedClientIp } from "~/server/auth/client-ip";
import {
  hasSessionCookie,
  readRequestSessionToken,
} from "~/server/auth/request-token";
import { toResponseBytes } from "~/server/binary-body";
import { readBoundedRequestBody } from "~/server/bounded-request-body";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { db } from "~/server/db";
import { emailOrigin } from "~/server/email/urls";
import {
  ALLOWED_IMAGE_TYPES,
  MAX_IMAGE_BYTES,
  authorizeHomeEditor,
  isActiveDirectUploadHomeEditor,
  isAllowedImageType,
  validateAndSanitizeHomeImage,
} from "~/server/home/images";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";
import { safeErrorMeta } from "~/server/transactions";

/** Allow a small amount of multipart/form-data framing overhead above MAX_IMAGE_BYTES. */
const MAX_MULTIPART_BYTES = MAX_IMAGE_BYTES + 64 * 1024;
const HOME_UPLOAD_WINDOW_MS = 15 * 60_000;
const HOME_UPLOAD_MAX_PER_IP = 60;
const HOME_UPLOAD_MAX_PER_USER = 30;
const noStoreHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  Vary: "Cookie",
};

/** Attach Cache-Control: no-store and X-Content-Type-Options: nosniff to every response. */
function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
) {
  return NextResponse.json(body, {
    ...init,
    headers: {
      ...init.headers,
      ...noStoreHeaders,
    },
  });
}

function throttledResponse(retryAfterMs: number) {
  return jsonResponse(
    { code: "RATE_LIMITED", error: "too many requests" },
    {
      status: 429,
      headers: {
        "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
      },
    },
  );
}

class HomeUploadForbiddenError extends Error {
  constructor() {
    super("forbidden");
  }
}

/**
 * Upload a landing-page image. Multipart `file` (+ optional `alt`). Restricted to active
 * ADMIN/HEAD landing editors with same-origin enforcement. Validates Content-Length before
 * buffering, verifies real image magic bytes, stores the bytes in Postgres with an AuditLog
 * entry, and returns the served URL. Node runtime (Prisma + Buffer).
 */
export async function POST(req: NextRequest) {
  try {
    return await withInFlightRequest(async () => {
    let expectedOrigin: string;
    try {
      expectedOrigin = emailOrigin();
    } catch {
      return jsonResponse({ code: "UNAVAILABLE", error: "unavailable" }, { status: 503 });
    }
    const rawFetchSite = req.headers.get("sec-fetch-site");
    if (
      rawFetchSite !== null &&
      rawFetchSite.trim().toLowerCase() !== "same-origin"
    ) {
      return jsonResponse({ code: "FORBIDDEN", error: "forbidden" }, { status: 403 });
    }
    if (req.headers.get("origin") !== expectedOrigin) {
      return jsonResponse({ code: "FORBIDDEN", error: "forbidden" }, { status: 403 });
    }

    const verifiedToken = hasSessionCookie(req)
      ? await readRequestSessionToken(req)
      : null;
    let expectedSessionVersion: number | undefined;
    let expectedHistoryAccessRevision: number | undefined;
    let chargedUserBucketFor: string | null = null;

    if (verifiedToken?.sub) {
      if (!Number.isSafeInteger(verifiedToken.sessionVersion)) {
        return jsonResponse({ code: "FORBIDDEN", error: "forbidden" }, { status: 403 });
      }
      expectedSessionVersion = verifiedToken.sessionVersion!;
      expectedHistoryAccessRevision =
        typeof verifiedToken.historyAccessRevision === "number" &&
        Number.isSafeInteger(verifiedToken.historyAccessRevision)
          ? verifiedToken.historyAccessRevision
          : 0;
      const userLimit = rateLimit(`home-images:user:${verifiedToken.sub}`, {
        max: HOME_UPLOAD_MAX_PER_USER,
        windowMs: HOME_UPLOAD_WINDOW_MS,
      });
      if (!userLimit.ok) {
        return throttledResponse(userLimit.retryAfterMs);
      }
      chargedUserBucketFor = verifiedToken.sub;
    } else {
      const ip = trustedClientIp(req.headers);
      const ipLimit = rateLimit(`home-images:ip:${ip}`, {
        max: HOME_UPLOAD_MAX_PER_IP,
        windowMs: HOME_UPLOAD_WINDOW_MS,
      });
      if (!ipLimit.ok) {
        return throttledResponse(ipLimit.retryAfterMs);
      }
    }

    try {
      const editor = await authorizeHomeEditor();
      if (!editor.ok || !editor.canDirectUpload || !editor.userId) {
        return jsonResponse({ code: "FORBIDDEN", error: "forbidden" }, { status: 403 });
      }
      if (verifiedToken?.sub && editor.userId !== verifiedToken.sub) {
        return jsonResponse({ code: "FORBIDDEN", error: "forbidden" }, { status: 403 });
      }

      if (chargedUserBucketFor !== editor.userId) {
        const userLimit = rateLimit(`home-images:user:${editor.userId}`, {
          max: HOME_UPLOAD_MAX_PER_USER,
          windowMs: HOME_UPLOAD_WINDOW_MS,
        });
        if (!userLimit.ok) {
          return throttledResponse(userLimit.retryAfterMs);
        }
      }

      const contentLengthRaw = req.headers.get("content-length");
      if (contentLengthRaw !== null) {
        const contentLength = Number(contentLengthRaw);
        if (!Number.isFinite(contentLength) || contentLength < 0) {
          return jsonResponse(
            { code: "BAD_REQUEST", error: "invalid content-length" },
            { status: 400 },
          );
        }
        if (contentLength > MAX_MULTIPART_BYTES) {
          return jsonResponse(
            {
              code: "TOO_LARGE",
              error: `file too large (max ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB)`,
            },
            { status: 413 },
          );
        }
      }

      const contentType = req.headers.get("content-type");
      if (!contentType) {
        return jsonResponse(
          { code: "BAD_REQUEST", error: "expected multipart form data" },
          { status: 400 },
        );
      }

      // Enforce the hard byte ceiling and read timeout while reading the stream so
      // chunked requests without Content-Length cannot buffer arbitrary memory.
      const bodyResult = await readBoundedRequestBody(req, {
        maxBytes: MAX_MULTIPART_BYTES,
      });
      if (bodyResult.status === "too_large") {
        return jsonResponse(
          {
            code: "TOO_LARGE",
            error: `file too large (max ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB)`,
          },
          { status: 413 },
        );
      }
      if (bodyResult.status === "timeout") {
        return jsonResponse(
          { code: "TIMEOUT", error: "request body read timed out" },
          { status: 408 },
        );
      }
      if (bodyResult.status === "invalid") {
        return jsonResponse(
          { code: "BAD_REQUEST", error: "expected multipart form data" },
          { status: 400 },
        );
      }

      let form: FormData;
      try {
        const boundedRequest = new Request(req.url, {
          method: "POST",
          headers: { "content-type": contentType },
          body: toResponseBytes(bodyResult.body),
        });
        form = await boundedRequest.formData();
      } catch {
        return jsonResponse(
          { code: "BAD_REQUEST", error: "expected multipart form data" },
          { status: 400 },
        );
      }

      const file = form.get("file");
      if (!(file instanceof File)) {
        return jsonResponse(
          { code: "MISSING_FILE", error: "missing file" },
          { status: 400 },
        );
      }
      if (!isAllowedImageType(file.type)) {
        return jsonResponse(
          {
            code: "UNSUPPORTED_TYPE",
            error: `unsupported type (allowed: ${ALLOWED_IMAGE_TYPES.join(", ")})`,
          },
          { status: 415 },
        );
      }
      if (file.size > MAX_IMAGE_BYTES) {
        return jsonResponse(
          {
            code: "TOO_LARGE",
            error: `file too large (max ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB)`,
          },
          { status: 413 },
        );
      }

      const altRaw = form.get("alt");
      const alt = typeof altRaw === "string" && altRaw.trim() ? altRaw.trim().slice(0, 300) : null;
      const bytes = Buffer.from(await file.arrayBuffer());

      // Guard against an empty / oversized / spoofed upload that slipped past declared headers.
      if (bytes.byteLength === 0) {
        return jsonResponse({ code: "EMPTY_FILE", error: "empty file" }, { status: 400 });
      }
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        return jsonResponse(
          {
            code: "TOO_LARGE",
            error: `file too large (max ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB)`,
          },
          { status: 413 },
        );
      }
      const sanitized = validateAndSanitizeHomeImage(bytes, file.type);
      if (!sanitized.ok) {
        const status =
          sanitized.code === "TOO_LARGE"
            ? 413
            : sanitized.code === "UNSUPPORTED_TYPE"
              ? 415
              : 400;
        return jsonResponse(
          {
            code: sanitized.code,
            error:
              sanitized.code === "UNSUPPORTED_TYPE"
                ? `unsupported type (allowed: ${ALLOWED_IMAGE_TYPES.join(", ")})`
                : sanitized.message,
          },
          { status },
        );
      }
      const detectedMime = sanitized.mimeType;
      const storedBytes = new Uint8Array(sanitized.data);

      const editorId = editor.userId;
      const image = await db.$transaction(async (tx) => {
        // Re-verify the acting editor under canonical lock order after buffering
        // the upload stream so mid-upload demotion, suspension, retirement, or
        // translation-capability revocation cannot commit a HomeImage or stale audit row.
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${editorId} FOR SHARE`;
        const actor = await tx.user.findUnique({
          where: { id: editorId },
          select: {
            id: true,
            name: true,
            username: true,
            role: true,
            canTranslate: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            emailVerifiedAt: true,
            mustChangePassword: true,
            sessionVersion: true,
            historyAccessRevision: true,
          },
        });
        if (
          !isActiveDirectUploadHomeEditor(actor) ||
          (expectedSessionVersion !== undefined &&
            actor.sessionVersion !== expectedSessionVersion) ||
          (expectedHistoryAccessRevision !== undefined &&
            actor.historyAccessRevision !== expectedHistoryAccessRevision)
        ) {
          throw new HomeUploadForbiddenError();
        }
        const actorName = actor.name ?? actor.username ?? null;
        const created = await tx.homeImage.create({
          data: {
            mimeType: detectedMime,
            data: storedBytes,
            byteSize: storedBytes.byteLength,
            alt,
            createdByName: actorName,
          },
          select: { id: true, alt: true, byteSize: true, createdAt: true },
        });
        await tx.auditLog.create({
          data: {
            userId: editorId,
            userName: actorName,
            action: "Uploaded home image",
            entity: "HomeImage",
            entityId: created.id,
            operation: "home.uploadImage",
            details: {
              actorRole: actor.role,
              outcome: "APPLIED",
              mimeType: detectedMime,
              byteSize: storedBytes.byteLength,
            },
          },
        });
        return created;
      });

      return jsonResponse({
        id: image.id,
        url: `/api/images/${encodeURIComponent(image.id)}`,
        alt: image.alt,
        byteSize: image.byteSize,
        createdAt: image.createdAt.toISOString(),
      });
    } catch (error) {
      if (error instanceof HomeUploadForbiddenError) {
        return jsonResponse({ code: "FORBIDDEN", error: "forbidden" }, { status: 403 });
      }
      console.error(
        "[home-images] Upload failed unexpectedly",
        safeErrorMeta(error),
      );
      return jsonResponse({ code: "UNAVAILABLE", error: "unavailable" }, { status: 503 });
    }
  });
  } catch (error) {
    if (error instanceof ShutdownAdmissionClosedError) {
      return jsonResponse({ error: "Service shutting down" }, { status: 503 });
    }
    throw error;
  }
}
