import { auth } from "~/server/auth";
import { db } from "~/server/db";

/**
 * Image-upload policy + the auth gate shared by the upload route handler. Editing the landing page
 * (text + news + images) requires both a management role (HEAD/ADMIN/COORDINATOR) and an
 * explicit `canTranslate` assignment. Direct image uploads are restricted to HEAD/ADMIN.
 * The editor entry and draft Preview reuse `authorizeHomeEditor`; API writes retain their own
 * authorization. Serving published images is public.
 */

const ELEVATED_ROLES = ["HEAD", "ADMIN", "COORDINATOR"];
const DIRECT_UPLOAD_ROLES = ["HEAD", "ADMIN"];

export type HomeEditorRecord = {
  id: string;
  role: string;
  canTranslate: boolean;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  emailVerifiedAt: Date | null;
  mustChangePassword: boolean;
};

/** Shared live-account eligibility check for landing-page editors. */
export function isActiveHomeEditorRecord(
  user: HomeEditorRecord | null | undefined,
): user is HomeEditorRecord {
  return Boolean(
    user &&
      !user.suspendedAt &&
      !user.mergedIntoId &&
      !user.recoveryVoidedAt &&
      user.emailVerifiedAt !== null &&
      !user.mustChangePassword &&
      user.canTranslate &&
      ELEVATED_ROLES.includes(user.role),
  );
}

/** Shared live-account eligibility check for direct landing-image uploads (HEAD/ADMIN + canTranslate). */
export function isActiveDirectUploadHomeEditor(
  user: HomeEditorRecord | null | undefined,
): user is HomeEditorRecord {
  return Boolean(
    isActiveHomeEditorRecord(user) && DIRECT_UPLOAD_ROLES.includes(user.role),
  );
}

/** Accepted raster types. SVG is intentionally excluded (it can carry scripts). */
export const ALLOWED_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type AllowedImageType = (typeof ALLOWED_IMAGE_TYPES)[number];

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB

export function isAllowedImageType(mime: string): mime is AllowedImageType {
  return (ALLOWED_IMAGE_TYPES as readonly string[]).includes(mime);
}

/** Sniff real image magic bytes (PNG, JPEG, WebP, GIF). Rejects SVG/HTML/arbitrary payloads. */
export function detectImageMimeType(bytes: Uint8Array): AllowedImageType | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  // GIF: GIF87a or GIF89a
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

/** Whether the current session may edit landing content; returns the editor's identity metadata. */
export async function authorizeHomeEditor(): Promise<{
  ok: boolean;
  userId: string | null;
  name: string | null;
  role: string | null;
  canDirectUpload: boolean;
}> {
  const session = await auth();
  if (!session?.user) {
    return {
      ok: false,
      userId: null,
      name: null,
      role: null,
      canDirectUpload: false,
    };
  }
  const name = session.user.name ?? null;
  const me = await db.user.findUnique({
    where: { id: session.user.id },
    select: {
      id: true,
      canTranslate: true,
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      emailVerifiedAt: true,
      mustChangePassword: true,
    },
  });
  const ok = isActiveHomeEditorRecord(me);
  const canDirectUpload = isActiveDirectUploadHomeEditor(me);
  return {
    ok,
    userId: ok ? me.id : null,
    name: ok ? name : null,
    role: ok ? me.role : null,
    canDirectUpload,
  };
}
