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
export const MAX_IMAGE_DIMENSION = 4096;
export const MAX_IMAGE_PIXELS = 16_777_216; // 4096 * 4096
export const MAX_GIF_FRAMES = 120;
export const MAX_IMAGE_FRAMES = MAX_GIF_FRAMES;

export type ImageSanitizationErrorCode =
  | "TOO_LARGE"
  | "UNSUPPORTED_TYPE"
  | "MALFORMED"
  | "DIMENSIONS_EXCEEDED"
  | "FRAMES_EXCEEDED";

export type ImageSanitizationResult =
  | {
      ok: true;
      mimeType: AllowedImageType;
      data: Uint8Array;
      width: number;
      height: number;
      strippedMetadata: boolean;
    }
  | {
      ok: false;
      code: ImageSanitizationErrorCode;
      message: string;
    };

export type AllowedDeclaredImageType = AllowedImageType | "image/apng";

/** Normalize declared upload MIME types, treating `image/apng` as an alias for `image/png`. */
function normalizeDeclaredImageMime(mime: string): AllowedImageType | null {
  const normalized = mime === "image/apng" ? "image/png" : mime;
  return (ALLOWED_IMAGE_TYPES as readonly string[]).includes(normalized)
    ? (normalized as AllowedImageType)
    : null;
}

export function isAllowedImageType(mime: string): mime is AllowedDeclaredImageType {
  return normalizeDeclaredImageMime(mime) !== null;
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

function readUInt16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
}

function readUInt24LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16)) >>>
    0
  );
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function writeUInt32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function writeUInt32LE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const EXIF_HEADER = Uint8Array.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"

function hasExifHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < EXIF_HEADER.byteLength) return false;
  for (let i = 0; i < EXIF_HEADER.byteLength; i += 1) {
    if (bytes[i] !== EXIF_HEADER[i]) return false;
  }
  return true;
}

/**
 * Extract TIFF IFD0 Tag 0x0112 (Orientation, values 1..8) from an EXIF payload.
 * Supports both little-endian ("II") and big-endian ("MM") TIFF headers.
 * Never retains any other tag or metadata from the source payload.
 */
function parseExifOrientation(
  payload: Uint8Array,
  requireExifHeader = false,
): number | null {
  let tiff: Uint8Array;
  if (hasExifHeader(payload)) {
    tiff = payload.subarray(EXIF_HEADER.byteLength);
  } else if (requireExifHeader) {
    return null;
  } else {
    tiff = payload;
  }

  if (tiff.byteLength < 8) return null;
  let littleEndian: boolean;
  if (tiff[0] === 0x49 && tiff[1] === 0x49) {
    littleEndian = true;
  } else if (tiff[0] === 0x4d && tiff[1] === 0x4d) {
    littleEndian = false;
  } else {
    return null;
  }

  const magic = littleEndian ? readUInt16LE(tiff, 2) : readUInt16BE(tiff, 2);
  if (magic !== 42) return null;

  const ifdOffset = littleEndian ? readUInt32LE(tiff, 4) : readUInt32BE(tiff, 4);
  if (ifdOffset < 8 || ifdOffset + 2 > tiff.byteLength) return null;

  const entryCount = littleEndian
    ? readUInt16LE(tiff, ifdOffset)
    : readUInt16BE(tiff, ifdOffset);
  const maxEntries = Math.floor((tiff.byteLength - (ifdOffset + 2)) / 12);
  const count = Math.min(entryCount, maxEntries);

  for (let i = 0; i < count; i += 1) {
    const entryOffset = ifdOffset + 2 + i * 12;
    const tag = littleEndian
      ? readUInt16LE(tiff, entryOffset)
      : readUInt16BE(tiff, entryOffset);
    if (tag !== 0x0112) continue;
    const type = littleEndian
      ? readUInt16LE(tiff, entryOffset + 2)
      : readUInt16BE(tiff, entryOffset + 2);
    const valCount = littleEndian
      ? readUInt32LE(tiff, entryOffset + 4)
      : readUInt32BE(tiff, entryOffset + 4);
    if (type === 3 && valCount === 1) {
      const value = littleEndian
        ? readUInt16LE(tiff, entryOffset + 8)
        : readUInt16BE(tiff, entryOffset + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
    return null;
  }

  return null;
}

/** Synthesize a 26-byte zero-PII TIFF containing ONLY IFD0 Tag 0x0112 (Orientation). */
function buildMinimalOrientationTiff(orientation: number): Uint8Array {
  return Uint8Array.from([
    0x49, 0x49, // "II" little-endian
    0x2a, 0x00, // TIFF magic 42
    0x08, 0x00, 0x00, 0x00, // IFD0 offset = 8
    0x01, 0x00, // 1 directory entry
    0x12, 0x01, // Tag 0x0112 (Orientation)
    0x03, 0x00, // Type 3 (SHORT)
    0x01, 0x00, 0x00, 0x00, // Count = 1
    orientation & 0xff, 0x00, 0x00, 0x00, // Orientation value + 2-byte pad
    0x00, 0x00, 0x00, 0x00, // Next IFD offset = 0
  ]);
}

function buildMinimalJpegExifPayload(orientation: number): Uint8Array {
  return concatUint8Arrays([EXIF_HEADER, buildMinimalOrientationTiff(orientation)]);
}

function buildMinimalJpegExifSegment(orientation: number): Uint8Array {
  const payload = buildMinimalJpegExifPayload(orientation);
  const segLen = payload.byteLength + 2;
  const out = new Uint8Array(2 + segLen);
  out[0] = 0xff;
  out[1] = 0xe1; // APP1
  out[2] = (segLen >>> 8) & 0xff;
  out[3] = segLen & 0xff;
  out.set(payload, 4);
  return out;
}

function buildPngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  writeUInt32BE(out, 0, data.byteLength);
  for (let i = 0; i < 4; i += 1) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(data, 8);
  writeUInt32BE(out, 8 + data.byteLength, crc32(out, 4, 8 + data.byteLength));
  return out;
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

function validateDimensions(
  width: number,
  height: number,
): { ok: true } | { ok: false; code: ImageSanitizationErrorCode; message: string } {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return { ok: false, code: "MALFORMED", message: "Invalid image dimensions." };
  }
  if (
    width > MAX_IMAGE_DIMENSION ||
    height > MAX_IMAGE_DIMENSION ||
    width * height > MAX_IMAGE_PIXELS
  ) {
    return {
      ok: false,
      code: "DIMENSIONS_EXCEEDED",
      message: `Image dimensions exceed maximum allowed (${MAX_IMAGE_DIMENSION}x${MAX_IMAGE_DIMENSION}).`,
    };
  }
  return { ok: true };
}

// IEEE 802.3 CRC-32 table for PNG chunk integrity verification.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Critical PNG chunks plus color/transparency rendering chunks.
 * APNG animation chunks (`acTL`/`fcTL`/`fdAT`) and `eXIf` orientation are validated
 * explicitly; textual/ancillary metadata chunks (`tEXt`/`zTXt`/`iTXt`/etc.) are stripped.
 */
const ALLOWED_PNG_CHUNKS = new Set([
  "IHDR",
  "PLTE",
  "IDAT",
  "IEND",
  "tRNS",
  "gAMA",
  "cHRM",
  "sRGB",
  "iCCP",
]);

function isValidPngChunkType(bytes: Uint8Array, offset: number): string | null {
  let type = "";
  for (let i = 0; i < 4; i += 1) {
    const b = bytes[offset + i]!;
    if (!((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a))) {
      return null;
    }
    type += String.fromCharCode(b);
  }
  return type;
}

function sanitizePng(bytes: Uint8Array): ImageSanitizationResult {
  if (bytes.byteLength < 8 + 12 + 13 + 12) {
    return { ok: false, code: "MALFORMED", message: "Truncated PNG image." };
  }
  const kept: Uint8Array[] = [bytes.subarray(0, 8)];
  let offset = 8;
  let sawIhdr = false;
  let sawIdat = false;
  let idatDataBytes = 0;
  let firstIdatKeptIndex = -1;
  let sawIend = false;
  let width = 0;
  let height = 0;
  let strippedMetadata = false;

  // EXIF orientation preservation state (synthesizes minimal zero-PII eXIf only for 2..8).
  let preservedOrientation: number | null = null;
  let sawExifChunk = false;
  let keptMinimalExifBeforeIdat = false;

  // Validated APNG state (bounded to MAX_IMAGE_FRAMES).
  let sawActl = false;
  let actlNumFrames = 0;
  let fctlCount = 0;
  let expectedApngSeq = 0;
  let sawPreIdatFctl = false;
  let sawPostIdatFctl = false;
  let awaitingFdat = false;
  let currentFrameDataBytes = 0;

  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) {
      return { ok: false, code: "MALFORMED", message: "Truncated PNG chunk header." };
    }
    const length = readUInt32BE(bytes, offset);
    if (length > 0x7fffffff) {
      return { ok: false, code: "MALFORMED", message: "Invalid PNG chunk length." };
    }
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > bytes.byteLength) {
      return { ok: false, code: "MALFORMED", message: "Truncated PNG chunk body." };
    }
    const chunkType = isValidPngChunkType(bytes, offset + 4);
    if (!chunkType) {
      return { ok: false, code: "MALFORMED", message: "Invalid PNG chunk type." };
    }
    const expectedCrc = readUInt32BE(bytes, offset + 8 + length);
    const actualCrc = crc32(bytes, offset + 4, offset + 8 + length);
    if (expectedCrc !== actualCrc) {
      return { ok: false, code: "MALFORMED", message: "Corrupted PNG chunk CRC." };
    }

    if (!sawIhdr) {
      if (chunkType !== "IHDR" || length !== 13) {
        return { ok: false, code: "MALFORMED", message: "PNG must begin with a valid IHDR chunk." };
      }
      width = readUInt32BE(bytes, offset + 8);
      height = readUInt32BE(bytes, offset + 12);
      const dimCheck = validateDimensions(width, height);
      if (!dimCheck.ok) return dimCheck;
      const bitDepth = bytes[offset + 16]!;
      const colorType = bytes[offset + 17]!;
      const compression = bytes[offset + 18]!;
      const filter = bytes[offset + 19]!;
      const interlace = bytes[offset + 20]!;
      const validColorTypes =
        colorType === 0 ||
        colorType === 2 ||
        colorType === 3 ||
        colorType === 4 ||
        colorType === 6;
      const validBitDepths =
        bitDepth === 1 ||
        bitDepth === 2 ||
        bitDepth === 4 ||
        bitDepth === 8 ||
        bitDepth === 16;
      if (
        !validColorTypes ||
        !validBitDepths ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        return { ok: false, code: "MALFORMED", message: "Invalid PNG IHDR parameters." };
      }
      sawIhdr = true;
    } else if (chunkType === "IHDR") {
      return { ok: false, code: "MALFORMED", message: "Duplicate PNG IHDR chunk." };
    }

    if (chunkType === "IEND") {
      if (length !== 0) {
        return { ok: false, code: "MALFORMED", message: "Invalid PNG IEND chunk." };
      }
      sawIend = true;
      kept.push(bytes.subarray(offset, chunkEnd));
      offset = chunkEnd;
      break;
    }

    if (chunkType === "eXIf") {
      const payload = bytes.subarray(offset + 8, offset + 8 + length);
      const orientation = parseExifOrientation(payload, false);
      if (
        !sawExifChunk &&
        !sawIdat &&
        orientation !== null &&
        orientation >= 2 &&
        orientation <= 8 &&
        bytesEqual(payload, buildMinimalOrientationTiff(orientation))
      ) {
        preservedOrientation = orientation;
        keptMinimalExifBeforeIdat = true;
        kept.push(bytes.subarray(offset, chunkEnd));
      } else {
        if (
          preservedOrientation === null &&
          orientation !== null &&
          orientation >= 2 &&
          orientation <= 8
        ) {
          preservedOrientation = orientation;
        }
        strippedMetadata = true;
      }
      sawExifChunk = true;
      offset = chunkEnd;
      continue;
    }

    if (chunkType === "acTL") {
      if (sawActl || sawIdat || length !== 8) {
        return { ok: false, code: "MALFORMED", message: "Invalid APNG acTL chunk." };
      }
      const numFrames = readUInt32BE(bytes, offset + 8);
      if (numFrames < 1) {
        return { ok: false, code: "MALFORMED", message: "Invalid APNG frame count." };
      }
      if (numFrames > MAX_IMAGE_FRAMES) {
        return {
          ok: false,
          code: "FRAMES_EXCEEDED",
          message: `APNG exceeds maximum allowed frames (${MAX_IMAGE_FRAMES}).`,
        };
      }
      sawActl = true;
      actlNumFrames = numFrames;
      kept.push(bytes.subarray(offset, chunkEnd));
      offset = chunkEnd;
      continue;
    }

    if (chunkType === "fcTL") {
      if (!sawActl || length !== 26 || awaitingFdat) {
        return { ok: false, code: "MALFORMED", message: "Invalid APNG fcTL chunk." };
      }
      const seq = readUInt32BE(bytes, offset + 8);
      if (seq !== expectedApngSeq) {
        return { ok: false, code: "MALFORMED", message: "Invalid APNG sequence number." };
      }
      const frameWidth = readUInt32BE(bytes, offset + 12);
      const frameHeight = readUInt32BE(bytes, offset + 16);
      const xOffset = readUInt32BE(bytes, offset + 20);
      const yOffset = readUInt32BE(bytes, offset + 24);
      const disposeOp = bytes[offset + 32]!;
      const blendOp = bytes[offset + 33]!;
      if (
        frameWidth < 1 ||
        frameHeight < 1 ||
        xOffset > width ||
        frameWidth > width - xOffset ||
        yOffset > height ||
        frameHeight > height - yOffset ||
        disposeOp > 2 ||
        blendOp > 1
      ) {
        return { ok: false, code: "MALFORMED", message: "Invalid APNG frame geometry or options." };
      }
      if (!sawIdat) {
        if (
          sawPreIdatFctl ||
          xOffset !== 0 ||
          yOffset !== 0 ||
          frameWidth !== width ||
          frameHeight !== height
        ) {
          return { ok: false, code: "MALFORMED", message: "Invalid APNG default frame control." };
        }
        sawPreIdatFctl = true;
      } else {
        sawPostIdatFctl = true;
        awaitingFdat = true;
        currentFrameDataBytes = 0;
      }
      fctlCount += 1;
      if (fctlCount > MAX_IMAGE_FRAMES) {
        return {
          ok: false,
          code: "FRAMES_EXCEEDED",
          message: `APNG exceeds maximum allowed frames (${MAX_IMAGE_FRAMES}).`,
        };
      }
      if (fctlCount > actlNumFrames) {
        return { ok: false, code: "MALFORMED", message: "APNG fcTL count exceeds acTL frame count." };
      }
      expectedApngSeq += 1;
      kept.push(bytes.subarray(offset, chunkEnd));
      offset = chunkEnd;
      continue;
    }

    if (chunkType === "fdAT") {
      if (!sawActl || !sawIdat || !sawPostIdatFctl || length < 4) {
        return { ok: false, code: "MALFORMED", message: "Invalid APNG fdAT chunk." };
      }
      const seq = readUInt32BE(bytes, offset + 8);
      if (seq !== expectedApngSeq) {
        return { ok: false, code: "MALFORMED", message: "Invalid APNG sequence number." };
      }
      expectedApngSeq += 1;
      currentFrameDataBytes += length - 4;
      if (currentFrameDataBytes > 0) {
        awaitingFdat = false;
      }
      kept.push(bytes.subarray(offset, chunkEnd));
      offset = chunkEnd;
      continue;
    }

    if (chunkType === "IDAT") {
      if (sawPostIdatFctl) {
        return {
          ok: false,
          code: "MALFORMED",
          message: "Unexpected PNG IDAT after APNG frame control.",
        };
      }
      if (!sawIdat) {
        firstIdatKeptIndex = kept.length;
      }
      sawIdat = true;
      idatDataBytes += length;
    }

    if (ALLOWED_PNG_CHUNKS.has(chunkType)) {
      kept.push(bytes.subarray(offset, chunkEnd));
    } else {
      strippedMetadata = true;
    }
    offset = chunkEnd;
  }

  if (
    !sawIhdr ||
    !sawIdat ||
    idatDataBytes === 0 ||
    !sawIend ||
    offset !== bytes.byteLength ||
    (sawActl && (fctlCount !== actlNumFrames || awaitingFdat))
  ) {
    return {
      ok: false,
      code: "MALFORMED",
      message: "Incomplete or malformed PNG stream.",
    };
  }

  if (preservedOrientation !== null && !keptMinimalExifBeforeIdat) {
    const minimalExif = buildPngChunk(
      "eXIf",
      buildMinimalOrientationTiff(preservedOrientation),
    );
    kept.splice(firstIdatKeptIndex, 0, minimalExif);
    strippedMetadata = true;
  }

  return {
    ok: true,
    mimeType: "image/png",
    data: strippedMetadata ? concatUint8Arrays(kept) : bytes,
    width,
    height,
    strippedMetadata,
  };
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

// Keep APP0 (JFIF), APP2 (ICC color profile), and APP14 (Adobe color transform).
// Strip APP1 (EXIF/XMP), APP13 (IPTC/Photoshop), COM (comments), and other APPn metadata.
function isStrippedJpegMarker(marker: number): boolean {
  if (marker === 0xfe) return true; // COM
  if (marker >= 0xe0 && marker <= 0xef) {
    return marker !== 0xe0 && marker !== 0xe2 && marker !== 0xee;
  }
  return false;
}

function sanitizeJpeg(bytes: Uint8Array): ImageSanitizationResult {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return { ok: false, code: "MALFORMED", message: "Truncated JPEG image." };
  }
  const kept: Uint8Array[] = [bytes.subarray(0, 2)];
  let offset = 2;
  let width = 0;
  let height = 0;
  let sawSof = false;
  let sawSos = false;
  let sawEoi = false;
  let strippedMetadata = false;
  let preservedOrientation: number | null = null;
  let sawExifApp1 = false;
  let keptMinimalExifAtStart = false;

  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      return { ok: false, code: "MALFORMED", message: "Unexpected byte in JPEG marker stream." };
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) {
      return { ok: false, code: "MALFORMED", message: "Truncated JPEG marker." };
    }
    const marker = bytes[offset]!;
    offset += 1;

    if (marker === 0x00 || marker === 0xd8) {
      return { ok: false, code: "MALFORMED", message: "Invalid JPEG marker." };
    }
    if (marker === 0xd9) {
      kept.push(new Uint8Array([0xff, 0xd9]));
      sawEoi = true;
      if (offset !== bytes.byteLength) {
        strippedMetadata = true;
      }
      break;
    }
    // Standalone markers without length field (TEM, RST0..RST7).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(new Uint8Array([0xff, marker]));
      continue;
    }

    if (offset + 2 > bytes.byteLength) {
      return { ok: false, code: "MALFORMED", message: "Truncated JPEG segment length." };
    }
    const segLen = readUInt16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.byteLength) {
      return { ok: false, code: "MALFORMED", message: "Invalid or truncated JPEG segment." };
    }

    const segBodyStart = offset;
    const segEnd = offset + segLen;

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segLen < 8) {
        return { ok: false, code: "MALFORMED", message: "Truncated JPEG SOF segment." };
      }
      const sofHeight = readUInt16BE(bytes, segBodyStart + 3);
      const sofWidth = readUInt16BE(bytes, segBodyStart + 5);
      const components = bytes[segBodyStart + 7]!;
      if (components < 1 || components > 4) {
        return { ok: false, code: "MALFORMED", message: "Invalid JPEG component count." };
      }
      const dimCheck = validateDimensions(sofWidth, sofHeight);
      if (!dimCheck.ok) return dimCheck;
      width = sofWidth;
      height = sofHeight;
      sawSof = true;
    }

    if (marker === 0xda) {
      // Start of Scan: copy header + entropy-coded scan bytes until next non-RST marker.
      if (segLen < 6) {
        return { ok: false, code: "MALFORMED", message: "Truncated JPEG SOS header." };
      }
      sawSos = true;
      let scanPos = segEnd;
      let foundNextMarker = false;
      while (scanPos < bytes.byteLength) {
        if (bytes[scanPos] !== 0xff) {
          scanPos += 1;
          continue;
        }
        let ffEnd = scanPos + 1;
        while (ffEnd < bytes.byteLength && bytes[ffEnd] === 0xff) {
          ffEnd += 1;
        }
        if (ffEnd >= bytes.byteLength) {
          return { ok: false, code: "MALFORMED", message: "Truncated JPEG scan data." };
        }
        const nextByte = bytes[ffEnd]!;
        if (nextByte === 0x00 || (nextByte >= 0xd0 && nextByte <= 0xd7)) {
          // Byte-stuffed 0xFF or restart marker inside entropy stream.
          scanPos = ffEnd + 1;
          continue;
        }
        // Reached the next real marker at `scanPos`.
        foundNextMarker = true;
        break;
      }
      if (!foundNextMarker) {
        return { ok: false, code: "MALFORMED", message: "Unterminated JPEG scan stream." };
      }
      kept.push(new Uint8Array([0xff, 0xda]), bytes.subarray(segBodyStart, scanPos));
      offset = scanPos;
      continue;
    }

    if (marker === 0xe1) {
      const payload = bytes.subarray(segBodyStart + 2, segEnd);
      if (hasExifHeader(payload)) {
        const orientation = parseExifOrientation(payload, true);
        if (
          !sawExifApp1 &&
          kept.length === 1 &&
          orientation !== null &&
          orientation >= 2 &&
          orientation <= 8 &&
          bytesEqual(payload, buildMinimalJpegExifPayload(orientation))
        ) {
          preservedOrientation = orientation;
          keptMinimalExifAtStart = true;
          kept.push(new Uint8Array([0xff, marker]), bytes.subarray(segBodyStart, segEnd));
        } else {
          if (
            preservedOrientation === null &&
            orientation !== null &&
            orientation >= 2 &&
            orientation <= 8
          ) {
            preservedOrientation = orientation;
          }
          strippedMetadata = true;
        }
        sawExifApp1 = true;
      } else {
        strippedMetadata = true;
      }
    } else if (isStrippedJpegMarker(marker)) {
      strippedMetadata = true;
    } else {
      kept.push(new Uint8Array([0xff, marker]), bytes.subarray(segBodyStart, segEnd));
    }
    offset = segEnd;
  }

  if (!sawSof || !sawSos || !sawEoi) {
    return {
      ok: false,
      code: "MALFORMED",
      message: "Incomplete JPEG image.",
    };
  }

  if (preservedOrientation !== null && !keptMinimalExifAtStart) {
    kept.splice(1, 0, buildMinimalJpegExifSegment(preservedOrientation));
    strippedMetadata = true;
  }

  return {
    ok: true,
    mimeType: "image/jpeg",
    data: strippedMetadata ? concatUint8Arrays(kept) : bytes,
    width,
    height,
    strippedMetadata,
  };
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

const ALLOWED_WEBP_CHUNKS = new Set([
  "VP8X",
  "ICCP",
  "ANIM",
  "ANMF",
  "ALPH",
  "VP8 ",
  "VP8L",
]);

function sanitizeWebp(bytes: Uint8Array): ImageSanitizationResult {
  if (bytes.byteLength < 20) {
    return { ok: false, code: "MALFORMED", message: "Truncated WebP image." };
  }
  const riffSize = readUInt32LE(bytes, 4);
  const declaredTotal = 8 + riffSize;
  if (riffSize < 12 || declaredTotal > bytes.byteLength) {
    return { ok: false, code: "MALFORMED", message: "Truncated WebP RIFF container." };
  }
  if (declaredTotal !== bytes.byteLength) {
    return { ok: false, code: "MALFORMED", message: "Trailing data after WebP RIFF container." };
  }

  let offset = 12;
  let width = 0;
  let height = 0;
  let hasImagePayload = false;
  let hasAlpha = false;
  let hasIcc = false;
  let anmfCount = 0;
  let vp8xFlags = -1;
  let exifChunkCount = 0;
  let exifChunkWasAlreadyMinimal = false;
  let preservedOrientation: number | null = null;
  let sawXmpChunk = false;
  let sawDroppedChunk = false;
  const keptChunks: { fourcc: string; payload: Uint8Array }[] = [];

  while (offset < declaredTotal) {
    if (offset + 8 > declaredTotal) {
      return { ok: false, code: "MALFORMED", message: "Truncated WebP chunk header." };
    }
    const fourcc = readFourCC(bytes, offset);
    const chunkSize = readUInt32LE(bytes, offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + chunkSize;
    const paddedEnd = payloadEnd + (chunkSize % 2);
    if (paddedEnd > declaredTotal) {
      return { ok: false, code: "MALFORMED", message: "Truncated WebP chunk payload." };
    }
    const payload = bytes.subarray(payloadStart, payloadEnd);

    if (fourcc === "VP8 ") {
      if (chunkSize < 10) {
        return { ok: false, code: "MALFORMED", message: "Truncated VP8 bitstream." };
      }
      // Keyframe check: bit 0 of byte 0 is 0; start code at bytes 3..5 is 9D 01 2A.
      if (
        (payload[0]! & 1) !== 0 ||
        payload[3] !== 0x9d ||
        payload[4] !== 0x01 ||
        payload[5] !== 0x2a
      ) {
        return { ok: false, code: "MALFORMED", message: "Invalid VP8 keyframe header." };
      }
      const w = readUInt16LE(payload, 6) & 0x3fff;
      const h = readUInt16LE(payload, 8) & 0x3fff;
      const dimCheck = validateDimensions(w, h);
      if (!dimCheck.ok) return dimCheck;
      if (width === 0) {
        width = w;
        height = h;
      }
      hasImagePayload = true;
    } else if (fourcc === "VP8L") {
      if (chunkSize < 5 || payload[0] !== 0x2f) {
        return { ok: false, code: "MALFORMED", message: "Invalid VP8L lossless header." };
      }
      const bits = readUInt32LE(payload, 1);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >>> 14) & 0x3fff) + 1;
      const dimCheck = validateDimensions(w, h);
      if (!dimCheck.ok) return dimCheck;
      if (width === 0) {
        width = w;
        height = h;
      }
      if ((payload[4]! & 0x10) !== 0) {
        hasAlpha = true;
      }
      hasImagePayload = true;
    } else if (fourcc === "ALPH") {
      hasAlpha = true;
    } else if (fourcc === "ICCP") {
      hasIcc = true;
    } else if (fourcc === "VP8X") {
      if (chunkSize < 10) {
        return { ok: false, code: "MALFORMED", message: "Invalid VP8X header." };
      }
      const w = 1 + readUInt24LE(payload, 4);
      const h = 1 + readUInt24LE(payload, 7);
      const dimCheck = validateDimensions(w, h);
      if (!dimCheck.ok) return dimCheck;
      width = w;
      height = h;
      vp8xFlags = payload[0]!;
    } else if (fourcc === "ANIM") {
      if (vp8xFlags === -1) {
        return {
          ok: false,
          code: "MALFORMED",
          message: "Invalid WebP animated chunk without VP8X header.",
        };
      }
    } else if (fourcc === "ANMF") {
      if (vp8xFlags === -1) {
        return {
          ok: false,
          code: "MALFORMED",
          message: "Invalid WebP animated chunk without VP8X header.",
        };
      }
      anmfCount += 1;
      if (anmfCount > MAX_IMAGE_FRAMES) {
        return {
          ok: false,
          code: "FRAMES_EXCEEDED",
          message: `WebP exceeds maximum allowed frames (${MAX_IMAGE_FRAMES}).`,
        };
      }
      hasImagePayload = true;
    }

    if (fourcc === "EXIF") {
      const orientation = parseExifOrientation(payload, false);
      if (
        exifChunkCount === 0 &&
        orientation !== null &&
        orientation >= 2 &&
        orientation <= 8
      ) {
        preservedOrientation = orientation;
        exifChunkWasAlreadyMinimal = bytesEqual(
          payload,
          buildMinimalOrientationTiff(orientation),
        );
      } else {
        exifChunkWasAlreadyMinimal = false;
      }
      exifChunkCount += 1;
    } else if (fourcc === "XMP ") {
      sawXmpChunk = true;
    } else if (ALLOWED_WEBP_CHUNKS.has(fourcc)) {
      keptChunks.push({ fourcc, payload });
    } else {
      sawDroppedChunk = true;
    }
    offset = paddedEnd;
  }

  if (!hasImagePayload || width < 1 || height < 1) {
    return {
      ok: false,
      code: "MALFORMED",
      message: "WebP container does not contain valid image data.",
    };
  }

  const keepExif = preservedOrientation !== null;
  const vp8xNeedsUpdate =
    vp8xFlags !== -1 &&
    ((vp8xFlags & 0x04) !== 0 || ((vp8xFlags & 0x08) !== 0) !== keepExif);
  const needSynthesizeVp8x = keepExif && vp8xFlags === -1;
  const needRewrite =
    sawXmpChunk ||
    sawDroppedChunk ||
    (exifChunkCount > 0 && !(exifChunkCount === 1 && keepExif && exifChunkWasAlreadyMinimal)) ||
    vp8xNeedsUpdate ||
    needSynthesizeVp8x;

  if (!needRewrite) {
    return {
      ok: true,
      mimeType: "image/webp",
      data: bytes,
      width,
      height,
      strippedMetadata: false,
    };
  }

  const outChunks: { fourcc: string; payload: Uint8Array }[] = [];
  if (needSynthesizeVp8x) {
    const vp8xPayload = new Uint8Array(10);
    let synthesizedFlags = 0x08; // EXIF flag
    if (hasAlpha) synthesizedFlags |= 0x10; // Alpha flag
    if (hasIcc) synthesizedFlags |= 0x20; // ICC profile flag
    vp8xPayload[0] = synthesizedFlags;
    const wMinus = width - 1;
    const hMinus = height - 1;
    vp8xPayload[4] = wMinus & 0xff;
    vp8xPayload[5] = (wMinus >>> 8) & 0xff;
    vp8xPayload[6] = (wMinus >>> 16) & 0xff;
    vp8xPayload[7] = hMinus & 0xff;
    vp8xPayload[8] = (hMinus >>> 8) & 0xff;
    vp8xPayload[9] = (hMinus >>> 16) & 0xff;
    outChunks.push({ fourcc: "VP8X", payload: vp8xPayload });
  }
  for (const chunk of keptChunks) {
    let chunkPayload = chunk.payload;
    if (chunk.fourcc === "VP8X" && chunkPayload.byteLength >= 1) {
      // Always clear XMP (bit 2 = 0x04); retain EXIF (bit 3 = 0x08) only for orientation 2..8.
      // Preserve existing feature flags (animation 0x02, alpha 0x10, ICC 0x20).
      const copy = new Uint8Array(chunkPayload);
      copy[0] = keepExif ? (copy[0]! & ~0x04) | 0x08 : copy[0]! & ~(0x08 | 0x04);
      chunkPayload = copy;
    }
    outChunks.push({ fourcc: chunk.fourcc, payload: chunkPayload });
  }
  if (preservedOrientation !== null) {
    outChunks.push({
      fourcc: "EXIF",
      payload: buildMinimalOrientationTiff(preservedOrientation),
    });
  }

  const outParts: Uint8Array[] = [];
  let payloadBytes = 4; // "WEBP"
  for (const chunk of outChunks) {
    const header = new Uint8Array(8);
    for (let i = 0; i < 4; i += 1) header[i] = chunk.fourcc.charCodeAt(i);
    writeUInt32LE(header, 4, chunk.payload.byteLength);
    outParts.push(header, chunk.payload);
    payloadBytes += 8 + chunk.payload.byteLength;
    if (chunk.payload.byteLength % 2 === 1) {
      outParts.push(new Uint8Array([0]));
      payloadBytes += 1;
    }
  }

  const riffHeader = new Uint8Array(12);
  riffHeader.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  writeUInt32LE(riffHeader, 4, payloadBytes);
  riffHeader.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP

  const output = concatUint8Arrays([riffHeader, ...outParts]);
  if (output.byteLength > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      code: "TOO_LARGE",
      message: `Image must be smaller than ${Math.floor(MAX_IMAGE_BYTES / (1024 * 1024))} MB.`,
    };
  }

  return {
    ok: true,
    mimeType: "image/webp",
    data: output,
    width,
    height,
    strippedMetadata: true,
  };
}

function skipGifSubBlocks(bytes: Uint8Array, start: number): number | null {
  let pos = start;
  while (pos < bytes.byteLength) {
    const size = bytes[pos]!;
    pos += 1;
    if (size === 0) return pos;
    if (pos + size > bytes.byteLength) return null;
    pos += size;
  }
  return null;
}

function sanitizeGif(bytes: Uint8Array): ImageSanitizationResult {
  if (bytes.byteLength < 14) {
    return { ok: false, code: "MALFORMED", message: "Truncated GIF image." };
  }
  const width = readUInt16LE(bytes, 6);
  const height = readUInt16LE(bytes, 8);
  const dimCheck = validateDimensions(width, height);
  if (!dimCheck.ok) return dimCheck;

  const packed = bytes[10]!;
  let offset = 13;
  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    if (offset + gctSize > bytes.byteLength) {
      return { ok: false, code: "MALFORMED", message: "Truncated GIF global color table." };
    }
    offset += gctSize;
  }

  const kept: Uint8Array[] = [bytes.subarray(0, offset)];
  let frameCount = 0;
  let sawTrailer = false;
  let strippedMetadata = false;

  while (offset < bytes.byteLength) {
    const introducer = bytes[offset]!;
    if (introducer === 0x3b) {
      kept.push(bytes.subarray(offset, offset + 1));
      offset += 1;
      sawTrailer = true;
      if (offset !== bytes.byteLength) {
        strippedMetadata = true;
      }
      break;
    }
    if (introducer === 0x2c) {
      // Image Descriptor
      if (offset + 10 > bytes.byteLength) {
        return { ok: false, code: "MALFORMED", message: "Truncated GIF image descriptor." };
      }
      const blockStart = offset;
      const imgLeft = readUInt16LE(bytes, offset + 1);
      const imgTop = readUInt16LE(bytes, offset + 3);
      const imgW = readUInt16LE(bytes, offset + 5);
      const imgH = readUInt16LE(bytes, offset + 7);
      const frameDimCheck = validateDimensions(imgW, imgH);
      if (!frameDimCheck.ok) return frameDimCheck;
      if (imgLeft + imgW > MAX_IMAGE_DIMENSION || imgTop + imgH > MAX_IMAGE_DIMENSION) {
        return {
          ok: false,
          code: "DIMENSIONS_EXCEEDED",
          message: `GIF frame exceeds maximum allowed (${MAX_IMAGE_DIMENSION}x${MAX_IMAGE_DIMENSION}).`,
        };
      }
      frameCount += 1;
      if (frameCount > MAX_GIF_FRAMES) {
        return {
          ok: false,
          code: "FRAMES_EXCEEDED",
          message: `GIF exceeds maximum allowed frames (${MAX_GIF_FRAMES}).`,
        };
      }
      const localPacked = bytes[offset + 9]!;
      offset += 10;
      if ((localPacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((localPacked & 0x07) + 1));
        if (offset + lctSize > bytes.byteLength) {
          return { ok: false, code: "MALFORMED", message: "Truncated GIF local color table." };
        }
        offset += lctSize;
      }
      if (offset >= bytes.byteLength) {
        return { ok: false, code: "MALFORMED", message: "Missing GIF LZW minimum code size." };
      }
      const lzwMinCodeSize = bytes[offset]!;
      if (lzwMinCodeSize < 2 || lzwMinCodeSize > 12) {
        return { ok: false, code: "MALFORMED", message: "Invalid GIF LZW minimum code size." };
      }
      offset += 1;
      const nextPos = skipGifSubBlocks(bytes, offset);
      if (nextPos === null) {
        return { ok: false, code: "MALFORMED", message: "Truncated GIF image data." };
      }
      kept.push(bytes.subarray(blockStart, nextPos));
      offset = nextPos;
      continue;
    }
    if (introducer === 0x21) {
      // Extension block
      if (offset + 2 >= bytes.byteLength) {
        return { ok: false, code: "MALFORMED", message: "Truncated GIF extension." };
      }
      const blockStart = offset;
      const label = bytes[offset + 1]!;
      if (label === 0xfe) {
        // Comment Extension: strip metadata.
        const nextPos = skipGifSubBlocks(bytes, offset + 2);
        if (nextPos === null) {
          return { ok: false, code: "MALFORMED", message: "Truncated GIF comment extension." };
        }
        strippedMetadata = true;
        offset = nextPos;
        continue;
      }
      if (label === 0xff) {
        // Application Extension: keep NETSCAPE2.0 / ANIMEXTS1.0 looping, strip XMP/other metadata.
        const appBlockSize = bytes[offset + 2]!;
        if (offset + 3 + appBlockSize > bytes.byteLength) {
          return { ok: false, code: "MALFORMED", message: "Truncated GIF application extension." };
        }
        const appId =
          appBlockSize === 11
            ? String.fromCharCode(...bytes.subarray(offset + 3, offset + 14))
            : "";
        const nextPos = skipGifSubBlocks(bytes, offset + 3 + appBlockSize);
        if (nextPos === null) {
          return { ok: false, code: "MALFORMED", message: "Truncated GIF application data." };
        }
        if (appId === "NETSCAPE2.0" || appId === "ANIMEXTS1.0") {
          kept.push(bytes.subarray(blockStart, nextPos));
        } else {
          strippedMetadata = true;
        }
        offset = nextPos;
        continue;
      }
      // Graphic Control Extension (0xF9) and other standard extensions.
      const nextPos = skipGifSubBlocks(bytes, offset + 2);
      if (nextPos === null) {
        return { ok: false, code: "MALFORMED", message: "Truncated GIF extension data." };
      }
      if (label === 0xf9) {
        kept.push(bytes.subarray(blockStart, nextPos));
      } else {
        strippedMetadata = true;
      }
      offset = nextPos;
      continue;
    }
    return { ok: false, code: "MALFORMED", message: "Unexpected block introducer in GIF stream." };
  }

  if (!sawTrailer || frameCount < 1) {
    return { ok: false, code: "MALFORMED", message: "Incomplete GIF image." };
  }

  return {
    ok: true,
    mimeType: "image/gif",
    data: strippedMetadata ? concatUint8Arrays(kept) : bytes,
    width,
    height,
    strippedMetadata,
  };
}

/**
 * Structurally validate an uploaded raster image (PNG, JPEG, WebP, GIF), enforce
 * dimension/pixel/frame bounds, and strip non-essential metadata (EXIF/GPS/XMP/IPTC/comments)
 * before storing `HomeImage.data` in PostgreSQL.
 */
export function validateAndSanitizeHomeImage(
  bytes: Uint8Array,
  declaredMime?: string,
): ImageSanitizationResult {
  if (bytes.byteLength === 0) {
    return { ok: false, code: "MALFORMED", message: "Empty image payload." };
  }
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      code: "TOO_LARGE",
      message: `Image exceeds maximum size (${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB).`,
    };
  }
  const detectedMime = detectImageMimeType(bytes);
  const normalizedDeclaredMime =
    declaredMime === undefined ? undefined : normalizeDeclaredImageMime(declaredMime);
  if (
    !detectedMime ||
    (declaredMime !== undefined &&
      (!normalizedDeclaredMime || detectedMime !== normalizedDeclaredMime))
  ) {
    return {
      ok: false,
      code: "UNSUPPORTED_TYPE",
      message: `Unsupported image type (allowed: ${ALLOWED_IMAGE_TYPES.join(", ")}).`,
    };
  }
  switch (detectedMime) {
    case "image/png":
      return sanitizePng(bytes);
    case "image/jpeg":
      return sanitizeJpeg(bytes);
    case "image/webp":
      return sanitizeWebp(bytes);
    case "image/gif":
      return sanitizeGif(bytes);
  }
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
