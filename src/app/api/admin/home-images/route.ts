import { type NextRequest, NextResponse } from "next/server";

import { trustedClientIp } from "~/server/auth/client-ip";
import { readBoundedRequestBody } from "~/server/bounded-request-body";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { db } from "~/server/db";
import { emailOrigin } from "~/server/email/urls";
import {
  ALLOWED_IMAGE_TYPES,
  MAX_IMAGE_BYTES,
  authorizeHomeEditor,
  detectImageMimeType,
  isActiveDirectUploadHomeEditor,
  isAllowedImageType,
} from "~/server/home/images";
import { rateLimit } from "~/server/rate-limit";
import { withInFlightRequest } from "~/server/shutdown";
import { safeErrorMeta } from "~/server/transactions";

/** Allow a small amount of multipart/form-data framing overhead above MAX_IMAGE_BYTES. */
const MAX_MULTIPART_BYTES = MAX_IMAGE_BYTES + 64 * 1024;
const HOME_UPLOAD_WINDOW_MS = 15 * 60_000;
const HOME_UPLOAD_MAX_PER_IP = 60;
const HOME_UPLOAD_MAX_PER_USER = 30;
const noStoreHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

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
  return withInFlightRequest(async () => {
    let expectedOrigin: string;
    try {
      expectedOrigin = emailOrigin();
    } catch {
      return NextResponse.json(
        { error: "unavailable" },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
    if (req.headers.get("origin") !== expectedOrigin) {
      return NextResponse.json(
        { error: "forbidden" },
        { status: 403, headers: noStoreHeaders },
      );
    }

    const ip = trustedClientIp(req.headers);
    const ipLimit = rateLimit(`home-images:ip:${ip}`, {
      max: HOME_UPLOAD_MAX_PER_IP,
      windowMs: HOME_UPLOAD_WINDOW_MS,
    });
    if (!ipLimit.ok) {
      return NextResponse.json(
        { error: "too many requests" },
        {
          status: 429,
          headers: {
            ...noStoreHeaders,
            "Retry-After": String(
              Math.max(1, Math.ceil(ipLimit.retryAfterMs / 1000)),
            ),
          },
        },
      );
    }

    try {
      const editor = await authorizeHomeEditor();
      if (!editor.ok || !editor.canDirectUpload || !editor.userId) {
        return NextResponse.json(
          { error: "forbidden" },
          { status: 403, headers: noStoreHeaders },
        );
      }

      const userLimit = rateLimit(`home-images:user:${editor.userId}`, {
        max: HOME_UPLOAD_MAX_PER_USER,
        windowMs: HOME_UPLOAD_WINDOW_MS,
      });
      if (!userLimit.ok) {
        return NextResponse.json(
          { error: "too many requests" },
          {
            status: 429,
            headers: {
              ...noStoreHeaders,
              "Retry-After": String(
                Math.max(1, Math.ceil(userLimit.retryAfterMs / 1000)),
              ),
            },
          },
        );
      }

      const contentLengthRaw = req.headers.get("content-length");
      if (contentLengthRaw !== null) {
        const contentLength = Number(contentLengthRaw);
        if (!Number.isFinite(contentLength) || contentLength < 0) {
          return NextResponse.json({ error: "invalid content-length" }, { status: 400 });
        }
        if (contentLength > MAX_MULTIPART_BYTES) {
          return NextResponse.json(
            { error: `file too large (max ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB)` },
            { status: 413 },
          );
        }
      }

      const contentType = req.headers.get("content-type");
      if (!contentType) {
        return NextResponse.json(
          { error: "expected multipart form data" },
          { status: 400 },
        );
      }

      // Enforce the hard byte ceiling and read timeout while reading the stream so
      // chunked requests without Content-Length cannot buffer arbitrary memory.
      const bodyResult = await readBoundedRequestBody(req, {
        maxBytes: MAX_MULTIPART_BYTES,
      });
      if (bodyResult.status === "too_large") {
        return NextResponse.json(
          {
            error: `file too large (max ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB)`,
          },
          { status: 413 },
        );
      }
      if (bodyResult.status === "timeout") {
        return NextResponse.json(
          { error: "request body read timed out" },
          { status: 408 },
        );
      }
      if (bodyResult.status === "invalid") {
        return NextResponse.json(
          { error: "expected multipart form data" },
          { status: 400 },
        );
      }

      let form: FormData;
      try {
        const boundedRequest = new Request(req.url, {
          method: "POST",
          headers: { "content-type": contentType },
          body: new Uint8Array(bodyResult.body),
        });
        form = await boundedRequest.formData();
      } catch {
        return NextResponse.json({ error: "expected multipart form data" }, { status: 400 });
      }

      const file = form.get("file");
      if (!(file instanceof File)) {
        return NextResponse.json({ error: "missing file" }, { status: 400 });
      }
      if (!isAllowedImageType(file.type)) {
        return NextResponse.json(
          { error: `unsupported type (allowed: ${ALLOWED_IMAGE_TYPES.join(", ")})` },
          { status: 415 },
        );
      }
      if (file.size > MAX_IMAGE_BYTES) {
        return NextResponse.json(
          { error: `file too large (max ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB)` },
          { status: 413 },
        );
      }

      const altRaw = form.get("alt");
      const alt = typeof altRaw === "string" && altRaw.trim() ? altRaw.trim().slice(0, 300) : null;
      const bytes = Buffer.from(await file.arrayBuffer());

      // Guard against an empty / oversized / spoofed upload that slipped past declared headers.
      if (bytes.byteLength === 0) {
        return NextResponse.json({ error: "empty file" }, { status: 400 });
      }
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        return NextResponse.json(
          { error: `file too large (max ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB)` },
          { status: 413 },
        );
      }
      const detectedMime = detectImageMimeType(bytes);
      if (!detectedMime || detectedMime !== file.type) {
        return NextResponse.json(
          { error: `unsupported type (allowed: ${ALLOWED_IMAGE_TYPES.join(", ")})` },
          { status: 415 },
        );
      }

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
          },
        });
        if (!isActiveDirectUploadHomeEditor(actor)) {
          throw new HomeUploadForbiddenError();
        }
        const actorName = actor.name ?? actor.username ?? null;
        const created = await tx.homeImage.create({
          data: {
            mimeType: detectedMime,
            data: bytes,
            byteSize: bytes.byteLength,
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
              byteSize: bytes.byteLength,
            },
          },
        });
        return created;
      });

      return NextResponse.json(
        {
          id: image.id,
          url: `/api/images/${encodeURIComponent(image.id)}`,
          alt: image.alt,
          byteSize: image.byteSize,
          createdAt: image.createdAt.toISOString(),
        },
        { headers: noStoreHeaders },
      );
    } catch (error) {
      if (error instanceof HomeUploadForbiddenError) {
        return NextResponse.json({ error: "forbidden" }, { status: 403 });
      }
      console.error(
        "[home-images] Upload failed unexpectedly",
        safeErrorMeta(error),
      );
      return NextResponse.json(
        { error: "unavailable" },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
  });
}
