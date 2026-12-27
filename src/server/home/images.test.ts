import { describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));

import {
  MAX_GIF_FRAMES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_FRAMES,
  detectImageMimeType,
  isAllowedImageType,
  validateAndSanitizeHomeImage,
} from "./images";

// ---- Synthetic valid fixture builders --------------------------------------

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

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of buf) {
    c = CRC32_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)), false);
  return out;
}

function makePng(
  width: number,
  height: number,
  extraChunks: Array<{ type: string; data: Uint8Array }> = [],
): Uint8Array {
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = pngChunk("IDAT", Uint8Array.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]));
  const iend = pngChunk("IEND", new Uint8Array(0));
  const parts = [
    sig,
    pngChunk("IHDR", ihdr),
    ...extraChunks.map((c) => pngChunk(c.type, c.data)),
    idat,
    iend,
  ];
  return Buffer.concat(parts);
}

function jpegSegment(marker: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.byteLength);
  out[0] = 0xff;
  out[1] = marker;
  const len = payload.byteLength + 2;
  out[2] = (len >>> 8) & 0xff;
  out[3] = len & 0xff;
  out.set(payload, 4);
  return out;
}

function makeJpeg(
  width: number,
  height: number,
  extraSegments: Array<{ marker: number; payload: Uint8Array }> = [],
): Uint8Array {
  const soi = Uint8Array.from([0xff, 0xd8]);
  const app0 = jpegSegment(
    0xe0,
    Buffer.from("JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00", "latin1"),
  );
  const sof0Payload = new Uint8Array(9);
  sof0Payload[0] = 8; // precision
  sof0Payload[1] = (height >>> 8) & 0xff;
  sof0Payload[2] = height & 0xff;
  sof0Payload[3] = (width >>> 8) & 0xff;
  sof0Payload[4] = width & 0xff;
  sof0Payload[5] = 1; // components
  sof0Payload[6] = 1;
  sof0Payload[7] = 0x11;
  sof0Payload[8] = 0;
  const sof0 = jpegSegment(0xc0, sof0Payload);
  const sos = jpegSegment(0xda, Uint8Array.from([1, 1, 0, 0, 63, 0]));
  const scanData = Uint8Array.from([0x12, 0xff, 0x00, 0x34, 0x56]);
  const eoi = Uint8Array.from([0xff, 0xd9]);
  return Buffer.concat([
    soi,
    app0,
    ...extraSegments.map((s) => jpegSegment(s.marker, s.payload)),
    sof0,
    sos,
    scanData,
    eoi,
  ]);
}

function webpChunk(fourcc: string, payload: Uint8Array): Uint8Array {
  const pad = payload.byteLength % 2;
  const out = new Uint8Array(8 + payload.byteLength + pad);
  for (let i = 0; i < 4; i += 1) out[i] = fourcc.charCodeAt(i);
  new DataView(out.buffer).setUint32(4, payload.byteLength, true);
  out.set(payload, 8);
  return out;
}

function makeWebpLossless(
  width: number,
  height: number,
  extraChunks: Array<{ fourcc: string; payload: Uint8Array }> = [],
): Uint8Array {
  const vp8lPayload = new Uint8Array(8);
  vp8lPayload[0] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  new DataView(vp8lPayload.buffer).setUint32(1, packed, true);

  const chunks: Uint8Array[] = [];
  if (extraChunks.length > 0) {
    const vp8xPayload = new Uint8Array(10);
    // Set EXIF (0x08) and XMP (0x04) bits.
    vp8xPayload[0] = 0x08 | 0x04;
    const wMinus = width - 1;
    const hMinus = height - 1;
    vp8xPayload[4] = wMinus & 0xff;
    vp8xPayload[5] = (wMinus >>> 8) & 0xff;
    vp8xPayload[6] = (wMinus >>> 16) & 0xff;
    vp8xPayload[7] = hMinus & 0xff;
    vp8xPayload[8] = (hMinus >>> 8) & 0xff;
    vp8xPayload[9] = (hMinus >>> 16) & 0xff;
    chunks.push(webpChunk("VP8X", vp8xPayload));
  }
  chunks.push(webpChunk("VP8L", vp8lPayload));
  for (const extra of extraChunks) {
    chunks.push(webpChunk(extra.fourcc, extra.payload));
  }

  const body = Buffer.concat(chunks);
  const riff = new Uint8Array(12);
  riff.set(Buffer.from("RIFF", "ascii"), 0);
  new DataView(riff.buffer).setUint32(4, 4 + body.byteLength, true);
  riff.set(Buffer.from("WEBP", "ascii"), 8);
  return Buffer.concat([riff, body]);
}

function makeGif(
  width: number,
  height: number,
  options: { frames?: number; comment?: string; xmp?: string } = {},
): Uint8Array {
  const frames = options.frames ?? 1;
  const header = new Uint8Array(13);
  header.set(Buffer.from("GIF89a", "ascii"), 0);
  const view = new DataView(header.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  header[10] = 0x00; // no GCT

  const parts: Uint8Array[] = [header];
  if (options.comment) {
    const commentBytes = Buffer.from(options.comment, "utf8");
    parts.push(
      Uint8Array.from([0x21, 0xfe, commentBytes.byteLength]),
      commentBytes,
      Uint8Array.from([0x00]),
    );
  }
  if (options.xmp) {
    const xmpBytes = Buffer.from(options.xmp, "utf8");
    parts.push(
      Uint8Array.from([0x21, 0xff, 11]),
      Buffer.from("XMP DataXMP", "ascii"),
      Uint8Array.from([xmpBytes.byteLength]),
      xmpBytes,
      Uint8Array.from([0x00]),
    );
  }
  for (let i = 0; i < frames; i += 1) {
    const desc = new Uint8Array(10);
    desc[0] = 0x2c;
    const dView = new DataView(desc.buffer);
    dView.setUint16(5, Math.min(width, 16), true);
    dView.setUint16(7, Math.min(height, 16), true);
    // LZW min code size = 2, 1-byte subblock, terminator
    const imgData = Uint8Array.from([0x02, 0x01, 0x44, 0x00]);
    parts.push(desc, imgData);
  }
  parts.push(Uint8Array.from([0x3b]));
  return Buffer.concat(parts);
}

function makeRichExifTiff(
  orientation: number,
  endian: "II" | "MM",
  secrets: { make: string; artist: string; gps: string },
): Uint8Array {
  const le = endian === "II";
  const makeBytes = Buffer.from(`${secrets.make}\0`, "ascii");
  const artistBytes = Buffer.from(`${secrets.artist}\0`, "ascii");
  const gpsBytes = Buffer.from(`${secrets.gps}\0`, "ascii");

  // Header (8) + IFD0 count (2) + 4 entries (48) + nextIFD (4) = 62 bytes before string values
  const dataStart = 62;
  const makeOffset = dataStart;
  const artistOffset = makeOffset + makeBytes.byteLength;
  const gpsOffset = artistOffset + artistBytes.byteLength;
  const total = gpsOffset + gpsBytes.byteLength;

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out[0] = endian.charCodeAt(0);
  out[1] = endian.charCodeAt(1);
  view.setUint16(2, 42, le);
  view.setUint32(4, 8, le); // IFD0 offset

  // 4 IFD0 entries: Make (0x010f), Orientation (0x0112), Artist (0x013b), Software/GPS (0x0131)
  view.setUint16(8, 4, le);
  let pos = 10;
  // Entry 1: Make (ASCII)
  view.setUint16(pos, 0x010f, le);
  view.setUint16(pos + 2, 2, le);
  view.setUint32(pos + 4, makeBytes.byteLength, le);
  view.setUint32(pos + 8, makeOffset, le);
  pos += 12;
  // Entry 2: Orientation (SHORT, count 1, inline value)
  view.setUint16(pos, 0x0112, le);
  view.setUint16(pos + 2, 3, le);
  view.setUint32(pos + 4, 1, le);
  view.setUint16(pos + 8, orientation, le);
  pos += 12;
  // Entry 3: Artist (ASCII)
  view.setUint16(pos, 0x013b, le);
  view.setUint16(pos + 2, 2, le);
  view.setUint32(pos + 4, artistBytes.byteLength, le);
  view.setUint32(pos + 8, artistOffset, le);
  pos += 12;
  // Entry 4: Software carrying GPS secret (ASCII)
  view.setUint16(pos, 0x0131, le);
  view.setUint16(pos + 2, 2, le);
  view.setUint32(pos + 4, gpsBytes.byteLength, le);
  view.setUint32(pos + 8, gpsOffset, le);
  pos += 12;
  // Next IFD = 0
  view.setUint32(pos, 0, le);

  out.set(makeBytes, makeOffset);
  out.set(artistBytes, artistOffset);
  out.set(gpsBytes, gpsOffset);
  return out;
}

function readOrientationFromTiff(tiff: Uint8Array): number | null {
  if (tiff.byteLength < 8) return null;
  const le = tiff[0] === 0x49 && tiff[1] === 0x49;
  const be = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!le && !be) return null;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, le) !== 42) return null;
  const ifdOffset = view.getUint32(4, le);
  const count = view.getUint16(ifdOffset, le);
  for (let i = 0; i < count; i += 1) {
    const off = ifdOffset + 2 + i * 12;
    if (view.getUint16(off, le) === 0x0112) {
      return view.getUint16(off + 8, le);
    }
  }
  return null;
}

function extractJpegApp1ExifTiff(jpeg: Uint8Array): Uint8Array | null {
  let offset = 2;
  while (offset + 4 <= jpeg.byteLength && jpeg[offset] === 0xff) {
    const marker = jpeg[offset + 1]!;
    if (marker === 0xd9 || marker === 0xda) break;
    const len = ((jpeg[offset + 2]! << 8) | jpeg[offset + 3]!) >>> 0;
    const payload = jpeg.subarray(offset + 4, offset + 2 + len);
    if (
      marker === 0xe1 &&
      payload.byteLength >= 6 &&
      Buffer.from(payload.subarray(0, 6)).toString("latin1") === "Exif\0\0"
    ) {
      return payload.subarray(6);
    }
    offset += 2 + len;
  }
  return null;
}

function listPngChunks(png: Uint8Array): Array<{ type: string; data: Uint8Array }> {
  const chunks: Array<{ type: string; data: Uint8Array }> = [];
  let offset = 8;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  while (offset + 12 <= png.byteLength) {
    const len = view.getUint32(offset, false);
    const type = Buffer.from(png.subarray(offset + 4, offset + 8)).toString("ascii");
    chunks.push({ type, data: png.subarray(offset + 8, offset + 8 + len) });
    offset += 12 + len;
  }
  return chunks;
}

function extractWebpChunk(webp: Uint8Array, targetFourcc: string): Uint8Array | null {
  let offset = 12;
  const view = new DataView(webp.buffer, webp.byteOffset, webp.byteLength);
  while (offset + 8 <= webp.byteLength) {
    const fourcc = Buffer.from(webp.subarray(offset, offset + 4)).toString("ascii");
    const size = view.getUint32(offset + 4, true);
    if (fourcc === targetFourcc) {
      return webp.subarray(offset + 8, offset + 8 + size);
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

function makeApng(
  width: number,
  height: number,
  numFrames: number,
  options: {
    extraChunks?: Array<{ type: string; data: Uint8Array }>;
    emitFrames?: number;
    badFctlGeometry?: boolean;
  } = {},
): Uint8Array {
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const actl = new Uint8Array(8);
  const actlView = new DataView(actl.buffer);
  actlView.setUint32(0, numFrames, false);
  actlView.setUint32(4, 0, false); // infinite loop

  const buildFctl = (seq: number, fw: number, fh: number, x = 0, y = 0) => {
    const buf = new Uint8Array(26);
    const v = new DataView(buf.buffer);
    v.setUint32(0, seq, false);
    v.setUint32(4, fw, false);
    v.setUint32(8, fh, false);
    v.setUint32(12, x, false);
    v.setUint32(16, y, false);
    v.setUint16(20, 1, false);
    v.setUint16(22, 10, false);
    buf[24] = 0; // dispose_op
    buf[25] = 0; // blend_op
    return buf;
  };

  const parts: Uint8Array[] = [sig, pngChunk("IHDR", ihdr), pngChunk("acTL", actl)];
  for (const extra of options.extraChunks ?? []) {
    parts.push(pngChunk(extra.type, extra.data));
  }

  const framesToEmit = options.emitFrames ?? Math.min(numFrames, 125);
  let seq = 0;
  if (framesToEmit >= 1) {
    parts.push(
      pngChunk(
        "fcTL",
        buildFctl(seq++, width, height, 0, 0),
      ),
    );
  }
  parts.push(
    pngChunk("IDAT", Uint8Array.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01])),
  );

  for (let i = 1; i < framesToEmit; i += 1) {
    const fw = options.badFctlGeometry ? width + 10 : width;
    parts.push(pngChunk("fcTL", buildFctl(seq++, fw, height, 0, 0)));
    const fdat = new Uint8Array(13);
    new DataView(fdat.buffer).setUint32(0, seq++, false);
    fdat.set([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01], 4);
    parts.push(pngChunk("fdAT", fdat));
  }

  parts.push(pngChunk("IEND", new Uint8Array(0)));
  return Buffer.concat(parts);
}

describe("validateAndSanitizeHomeImage", () => {
  it("strips PNG eXIf/tEXt/zTXt/iTXt metadata while keeping critical and color-profile chunks", () => {
    const gpsSecret = "GPS_LAT_31.2304_LON_121.4737";
    const srgbPayload = Uint8Array.from([0]);
    const input = makePng(640, 480, [
      { type: "sRGB", data: srgbPayload },
      { type: "eXIf", data: Buffer.from(`Exif\0\0${gpsSecret}`, "utf8") },
      { type: "tEXt", data: Buffer.from(`Author\0${gpsSecret}`, "utf8") },
      { type: "zTXt", data: Buffer.from(`Comment\0\0${gpsSecret}`, "utf8") },
      { type: "iTXt", data: Buffer.from(`XML:com.adobe.xmp\0\0\0\0\0${gpsSecret}`, "utf8") },
    ]);

    const result = validateAndSanitizeHomeImage(input, "image/png");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mimeType).toBe("image/png");
    expect(result.width).toBe(640);
    expect(result.height).toBe(480);
    expect(result.strippedMetadata).toBe(true);
    const outText = Buffer.from(result.data).toString("latin1");
    expect(outText).not.toContain(gpsSecret);
    expect(outText).not.toContain("eXIf");
    expect(outText).not.toContain("tEXt");
    expect(outText).not.toContain("zTXt");
    expect(outText).not.toContain("iTXt");
    expect(outText).toContain("sRGB");
    expect(outText).toContain("IHDR");
    expect(outText).toContain("IDAT");
    expect(outText).toContain("IEND");
    // Re-validating the sanitized output must pass cleanly with zero further stripping.
    const recheck = validateAndSanitizeHomeImage(result.data, "image/png");
    expect(recheck).toMatchObject({ ok: true, strippedMetadata: false, width: 640, height: 480 });
  });

  it("strips JPEG APP1 (EXIF/GPS/XMP), APP13 (IPTC), and COM while preserving JFIF and ICC APP2", () => {
    const gpsSecret = "EXIF_GPS_SECRET_COORDINATES";
    const iptcSecret = "IPTC_PHOTOSHOP_AUTHOR";
    const commentSecret = "CAMERA_COMMENT_SECRET";
    const iccMarker = "ICC_PROFILE_KEEP_ME";

    const input = makeJpeg(1280, 720, [
      { marker: 0xe1, payload: Buffer.from(`Exif\0\0${gpsSecret}`, "utf8") },
      { marker: 0xed, payload: Buffer.from(`Photoshop 3.0\0${iptcSecret}`, "utf8") },
      { marker: 0xfe, payload: Buffer.from(commentSecret, "utf8") },
      { marker: 0xe2, payload: Buffer.from(iccMarker, "utf8") },
    ]);

    const result = validateAndSanitizeHomeImage(input, "image/jpeg");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mimeType).toBe("image/jpeg");
    expect(result.width).toBe(1280);
    expect(result.height).toBe(720);
    expect(result.strippedMetadata).toBe(true);
    const outText = Buffer.from(result.data).toString("latin1");
    expect(outText).not.toContain(gpsSecret);
    expect(outText).not.toContain(iptcSecret);
    expect(outText).not.toContain(commentSecret);
    expect(outText).toContain("JFIF");
    expect(outText).toContain(iccMarker);

    const recheck = validateAndSanitizeHomeImage(result.data, "image/jpeg");
    expect(recheck).toMatchObject({ ok: true, strippedMetadata: false, width: 1280, height: 720 });
  });

  it("strips WebP EXIF and XMP chunks, clears VP8X metadata bits, and recomputes RIFF length", () => {
    const exifSecret = "WEBP_EXIF_GPS_SECRET";
    const xmpSecret = "WEBP_XMP_CREATOR_SECRET";
    const input = makeWebpLossless(800, 600, [
      { fourcc: "EXIF", payload: Buffer.from(exifSecret, "utf8") },
      { fourcc: "XMP ", payload: Buffer.from(xmpSecret, "utf8") },
    ]);

    const result = validateAndSanitizeHomeImage(input, "image/webp");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mimeType).toBe("image/webp");
    expect(result.width).toBe(800);
    expect(result.height).toBe(600);
    expect(result.strippedMetadata).toBe(true);
    const outText = Buffer.from(result.data).toString("latin1");
    expect(outText).not.toContain(exifSecret);
    expect(outText).not.toContain(xmpSecret);
    expect(outText).not.toContain("EXIF");
    expect(outText).not.toContain("XMP ");
    // Verify RIFF size matches sanitized byteLength - 8 and VP8X EXIF/XMP flags are cleared.
    const view = new DataView(result.data.buffer, result.data.byteOffset, result.data.byteLength);
    expect(view.getUint32(4, true)).toBe(result.data.byteLength - 8);
    expect(result.data[20]! & (0x08 | 0x04)).toBe(0);

    const recheck = validateAndSanitizeHomeImage(result.data, "image/webp");
    expect(recheck).toMatchObject({ ok: true, strippedMetadata: false, width: 800, height: 600 });
  });

  it("strips GIF comment and XMP extensions and preserves valid animated GIFs within frame cap", () => {
    const input = makeGif(320, 240, {
      frames: 3,
      comment: "GIF_SECRET_COMMENT",
      xmp: "GIF_SECRET_XMP",
    });

    const result = validateAndSanitizeHomeImage(input, "image/gif");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mimeType).toBe("image/gif");
    expect(result.width).toBe(320);
    expect(result.height).toBe(240);
    expect(result.strippedMetadata).toBe(true);
    const outText = Buffer.from(result.data).toString("latin1");
    expect(outText).not.toContain("GIF_SECRET_COMMENT");
    expect(outText).not.toContain("GIF_SECRET_XMP");

    const recheck = validateAndSanitizeHomeImage(result.data, "image/gif");
    expect(recheck).toMatchObject({ ok: true, strippedMetadata: false, width: 320, height: 240 });
  });

  it("rejects extreme image dimensions across all four formats", () => {
    const oversized = MAX_IMAGE_DIMENSION + 1;
    expect(validateAndSanitizeHomeImage(makePng(oversized, 100), "image/png")).toMatchObject({
      ok: false,
      code: "DIMENSIONS_EXCEEDED",
    });
    expect(validateAndSanitizeHomeImage(makeJpeg(100, oversized), "image/jpeg")).toMatchObject({
      ok: false,
      code: "DIMENSIONS_EXCEEDED",
    });
    expect(validateAndSanitizeHomeImage(makeWebpLossless(oversized, 100), "image/webp")).toMatchObject({
      ok: false,
      code: "DIMENSIONS_EXCEEDED",
    });
    expect(validateAndSanitizeHomeImage(makeGif(oversized, 100), "image/gif")).toMatchObject({
      ok: false,
      code: "DIMENSIONS_EXCEEDED",
    });
  });

  it("rejects GIFs exceeding MAX_GIF_FRAMES", () => {
    const tooManyFrames = makeGif(16, 16, { frames: MAX_GIF_FRAMES + 1 });
    expect(validateAndSanitizeHomeImage(tooManyFrames, "image/gif")).toMatchObject({
      ok: false,
      code: "FRAMES_EXCEEDED",
    });

    const atLimit = makeGif(16, 16, { frames: MAX_GIF_FRAMES });
    expect(validateAndSanitizeHomeImage(atLimit, "image/gif")).toMatchObject({
      ok: true,
    });
  });

  it("rejects truncated, corrupted-CRC, SVG/HTML, oversized, and MIME-mismatched payloads", () => {
    // Truncated PNG (magic bytes only)
    const magicPng = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(detectImageMimeType(magicPng)).toBe("image/png");
    expect(validateAndSanitizeHomeImage(magicPng, "image/png")).toMatchObject({
      ok: false,
      code: "MALFORMED",
    });

    // Corrupted PNG CRC
    const validPng = new Uint8Array(makePng(10, 10));
    validPng[validPng.byteLength - 1] = validPng[validPng.byteLength - 1]! ^ 0xff;
    expect(validateAndSanitizeHomeImage(validPng, "image/png")).toMatchObject({
      ok: false,
      code: "MALFORMED",
    });

    // Truncated JPEG (missing EOI)
    const validJpeg = makeJpeg(10, 10);
    expect(
      validateAndSanitizeHomeImage(validJpeg.subarray(0, validJpeg.byteLength - 2), "image/jpeg"),
    ).toMatchObject({ ok: false, code: "MALFORMED" });

    // Truncated WebP
    const validWebp = makeWebpLossless(10, 10);
    expect(
      validateAndSanitizeHomeImage(validWebp.subarray(0, validWebp.byteLength - 3), "image/webp"),
    ).toMatchObject({ ok: false, code: "MALFORMED" });

    // Truncated GIF (missing trailer)
    const validGif = makeGif(10, 10);
    expect(
      validateAndSanitizeHomeImage(validGif.subarray(0, validGif.byteLength - 1), "image/gif"),
    ).toMatchObject({ ok: false, code: "MALFORMED" });

    // SVG payload rejected as unsupported
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(validateAndSanitizeHomeImage(svg, "image/png")).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_TYPE",
    });

    // Declared MIME mismatch
    expect(validateAndSanitizeHomeImage(makePng(10, 10), "image/jpeg")).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_TYPE",
    });

    // Oversized buffer
    expect(
      validateAndSanitizeHomeImage(new Uint8Array(MAX_IMAGE_BYTES + 1), "image/png"),
    ).toMatchObject({ ok: false, code: "TOO_LARGE" });
  });

  it.each(["II", "MM"] as const)(
    "preserves EXIF orientation 6 across JPEG, PNG, and WebP (%s TIFF) while removing 100%% of PII/GPS/camera/XMP/IPTC metadata",
    (endian) => {
      const secrets = {
        make: "CanonSecretCameraMake",
        artist: "JaneDoePrivateAuthor",
        gps: "GPS_31.2304N_121.4737E",
      };
      const richTiff = makeRichExifTiff(6, endian, secrets);
      const xmpSecret = "XMP_PRIVATE_EDIT_HISTORY";
      const iptcSecret = "IPTC_PRIVATE_CAPTION";

      // 1) JPEG with orientation 6 + camera/GPS/XMP/IPTC
      const jpegInput = makeJpeg(1200, 900, [
        {
          marker: 0xe1,
          payload: Buffer.concat([Buffer.from("Exif\0\0", "latin1"), richTiff]),
        },
        {
          marker: 0xe1,
          payload: Buffer.from(`http://ns.adobe.com/xap/1.0/\0${xmpSecret}`, "utf8"),
        },
        { marker: 0xed, payload: Buffer.from(`Photoshop 3.0\0${iptcSecret}`, "utf8") },
      ]);
      const jpegOut = validateAndSanitizeHomeImage(jpegInput, "image/jpeg");
      expect(jpegOut.ok).toBe(true);
      if (!jpegOut.ok) return;
      expect(jpegOut.strippedMetadata).toBe(true);
      const jpegText = Buffer.from(jpegOut.data).toString("latin1");
      expect(jpegText).not.toContain(secrets.make);
      expect(jpegText).not.toContain(secrets.artist);
      expect(jpegText).not.toContain(secrets.gps);
      expect(jpegText).not.toContain(xmpSecret);
      expect(jpegText).not.toContain(iptcSecret);
      // Minimal APP1 right after SOI (offset 2) with exact 26-byte orientation-6 TIFF
      expect(jpegOut.data[2]).toBe(0xff);
      expect(jpegOut.data[3]).toBe(0xe1);
      const jpegExifTiff = extractJpegApp1ExifTiff(jpegOut.data);
      expect(jpegExifTiff?.byteLength).toBe(26);
      expect(readOrientationFromTiff(jpegExifTiff!)).toBe(6);
      // Re-sanitizing is idempotent with zero further stripping
      expect(validateAndSanitizeHomeImage(jpegOut.data, "image/jpeg")).toMatchObject({
        ok: true,
        strippedMetadata: false,
      });

      // 2) PNG with orientation 6 eXIf + tEXt metadata
      const pngInput = makePng(640, 480, [
        { type: "eXIf", data: richTiff },
        { type: "tEXt", data: Buffer.from(`Author\0${secrets.artist}`, "utf8") },
      ]);
      const pngOut = validateAndSanitizeHomeImage(pngInput, "image/png");
      expect(pngOut.ok).toBe(true);
      if (!pngOut.ok) return;
      expect(pngOut.strippedMetadata).toBe(true);
      const pngText = Buffer.from(pngOut.data).toString("latin1");
      expect(pngText).not.toContain(secrets.make);
      expect(pngText).not.toContain(secrets.artist);
      expect(pngText).not.toContain(secrets.gps);
      const pngChunks = listPngChunks(pngOut.data);
      const exifIdx = pngChunks.findIndex((c) => c.type === "eXIf");
      const idatIdx = pngChunks.findIndex((c) => c.type === "IDAT");
      expect(exifIdx).toBeGreaterThan(0);
      expect(exifIdx).toBeLessThan(idatIdx);
      expect(pngChunks[exifIdx]!.data.byteLength).toBe(26);
      expect(readOrientationFromTiff(pngChunks[exifIdx]!.data)).toBe(6);
      expect(validateAndSanitizeHomeImage(pngOut.data, "image/png")).toMatchObject({
        ok: true,
        strippedMetadata: false,
      });

      // 3) WebP with orientation 6 EXIF + XMP
      const webpInput = makeWebpLossless(800, 600, [
        { fourcc: "EXIF", payload: richTiff },
        { fourcc: "XMP ", payload: Buffer.from(xmpSecret, "utf8") },
      ]);
      const webpOut = validateAndSanitizeHomeImage(webpInput, "image/webp");
      expect(webpOut.ok).toBe(true);
      if (!webpOut.ok) return;
      expect(webpOut.strippedMetadata).toBe(true);
      const webpText = Buffer.from(webpOut.data).toString("latin1");
      expect(webpText).not.toContain(secrets.make);
      expect(webpText).not.toContain(secrets.artist);
      expect(webpText).not.toContain(secrets.gps);
      expect(webpText).not.toContain(xmpSecret);
      expect(webpText).not.toContain("XMP ");
      const webpExif = extractWebpChunk(webpOut.data, "EXIF");
      expect(webpExif?.byteLength).toBe(26);
      expect(readOrientationFromTiff(webpExif!)).toBe(6);
      // VP8X EXIF bit (0x08) retained, XMP bit (0x04) cleared, RIFF size exact
      const vp8x = extractWebpChunk(webpOut.data, "VP8X");
      expect(vp8x![0]! & 0x08).toBe(0x08);
      expect(vp8x![0]! & 0x04).toBe(0);
      const riffView = new DataView(
        webpOut.data.buffer,
        webpOut.data.byteOffset,
        webpOut.data.byteLength,
      );
      expect(riffView.getUint32(4, true)).toBe(webpOut.data.byteLength - 8);
      expect(validateAndSanitizeHomeImage(webpOut.data, "image/webp")).toMatchObject({
        ok: true,
        strippedMetadata: false,
      });
    },
  );

  it("completely strips EXIF when orientation is default (1) across JPEG, PNG, and WebP", () => {
    const normalTiff = makeRichExifTiff(1, "II", {
      make: "CameraMake",
      artist: "Author",
      gps: "GPS_SECRET",
    });

    const jpegOut = validateAndSanitizeHomeImage(
      makeJpeg(400, 300, [
        {
          marker: 0xe1,
          payload: Buffer.concat([Buffer.from("Exif\0\0", "latin1"), normalTiff]),
        },
      ]),
      "image/jpeg",
    );
    expect(jpegOut.ok).toBe(true);
    if (jpegOut.ok) {
      expect(extractJpegApp1ExifTiff(jpegOut.data)).toBeNull();
    }

    const pngOut = validateAndSanitizeHomeImage(
      makePng(400, 300, [{ type: "eXIf", data: normalTiff }]),
      "image/png",
    );
    expect(pngOut.ok).toBe(true);
    if (pngOut.ok) {
      expect(listPngChunks(pngOut.data).some((c) => c.type === "eXIf")).toBe(false);
    }

    const webpOut = validateAndSanitizeHomeImage(
      makeWebpLossless(400, 300, [{ fourcc: "EXIF", payload: normalTiff }]),
      "image/webp",
    );
    expect(webpOut.ok).toBe(true);
    if (webpOut.ok) {
      expect(extractWebpChunk(webpOut.data, "EXIF")).toBeNull();
      const vp8x = extractWebpChunk(webpOut.data, "VP8X");
      expect(vp8x![0]! & (0x08 | 0x04)).toBe(0);
    }
  });

  it("preserves validated 2-frame APNG animation chunks while stripping metadata and rejects >120-frame or malformed APNGs", () => {
    const validApng = makeApng(64, 64, 2, {
      extraChunks: [
        { type: "tEXt", data: Buffer.from("Author\0APNG_SECRET_AUTHOR", "utf8") },
      ],
    });
    const kept = validateAndSanitizeHomeImage(validApng, "image/png");
    expect(kept.ok).toBe(true);
    if (!kept.ok) return;
    expect(kept.strippedMetadata).toBe(true);
    const outText = Buffer.from(kept.data).toString("latin1");
    expect(outText).not.toContain("APNG_SECRET_AUTHOR");
    const chunkTypes = listPngChunks(kept.data).map((c) => c.type);
    expect(chunkTypes).toContain("acTL");
    expect(chunkTypes.filter((t) => t === "fcTL")).toHaveLength(2);
    expect(chunkTypes.filter((t) => t === "fdAT")).toHaveLength(1);
    expect(validateAndSanitizeHomeImage(kept.data, "image/png")).toMatchObject({
      ok: true,
      strippedMetadata: false,
    });

    // Reject APNG exceeding MAX_IMAGE_FRAMES (120)
    const tooManyFramesApng = makeApng(32, 32, MAX_IMAGE_FRAMES + 1, { emitFrames: 2 });
    expect(validateAndSanitizeHomeImage(tooManyFramesApng, "image/png")).toMatchObject({
      ok: false,
      code: "FRAMES_EXCEEDED",
    });

    // Reject APNG with num_frames === 0
    const zeroFramesApng = makeApng(32, 32, 0, { emitFrames: 0 });
    expect(validateAndSanitizeHomeImage(zeroFramesApng, "image/png")).toMatchObject({
      ok: false,
      code: "MALFORMED",
    });

    // Reject APNG with out-of-bounds fcTL geometry
    const badGeometryApng = makeApng(32, 32, 2, { badFctlGeometry: true });
    expect(validateAndSanitizeHomeImage(badGeometryApng, "image/png")).toMatchObject({
      ok: false,
      code: "MALFORMED",
    });
  });

  it("derives VP8X alpha/ICC flags when synthesizing VP8X for orientation 6, preserves animation flag, and rejects animated chunks without VP8X", () => {
    const richTiff = makeRichExifTiff(6, "II", {
      make: "CameraMake",
      artist: "SecretArtist",
      gps: "GPS_SECRET",
    });

    const makeRawWebp = (chunks: Array<{ fourcc: string; payload: Uint8Array }>) => {
      const body = Buffer.concat(chunks.map((c) => webpChunk(c.fourcc, c.payload)));
      const riff = new Uint8Array(12);
      riff.set(Buffer.from("RIFF", "ascii"), 0);
      new DataView(riff.buffer).setUint32(4, 4 + body.byteLength, true);
      riff.set(Buffer.from("WEBP", "ascii"), 8);
      return Buffer.concat([riff, body]);
    };

    const makeVp8lPayload = (width: number, height: number, alpha: boolean) => {
      const vp8l = new Uint8Array(8);
      vp8l[0] = 0x2f;
      const packed =
        ((width - 1) & 0x3fff) |
        (((height - 1) & 0x3fff) << 14) |
        (alpha ? 1 << 28 : 0);
      new DataView(vp8l.buffer).setUint32(1, packed >>> 0, true);
      return vp8l;
    };

    // 1) Transparent VP8L without VP8X + orientation 6 EXIF -> synthesized VP8X sets Alpha (0x10) + EXIF (0x08).
    const transparentVp8l = makeRawWebp([
      { fourcc: "VP8L", payload: makeVp8lPayload(320, 240, true) },
      { fourcc: "EXIF", payload: richTiff },
    ]);
    const alphaRes = validateAndSanitizeHomeImage(transparentVp8l, "image/webp");
    expect(alphaRes.ok).toBe(true);
    if (!alphaRes.ok) return;
    const alphaVp8x = extractWebpChunk(alphaRes.data, "VP8X");
    expect(alphaVp8x).not.toBeNull();
    expect(alphaVp8x![0]).toBe(0x10 | 0x08);
    expect(readOrientationFromTiff(extractWebpChunk(alphaRes.data, "EXIF")!)).toBe(6);
    expect(validateAndSanitizeHomeImage(alphaRes.data, "image/webp")).toMatchObject({
      ok: true,
      strippedMetadata: false,
    });

    // 2) Transparent VP8L + ICCP without VP8X + orientation 6 EXIF -> synthesized VP8X sets ICC (0x20) + Alpha (0x10) + EXIF (0x08).
    const transparentIccVp8l = makeRawWebp([
      { fourcc: "ICCP", payload: Buffer.from("ICC_PROFILE_DATA", "ascii") },
      { fourcc: "VP8L", payload: makeVp8lPayload(320, 240, true) },
      { fourcc: "EXIF", payload: richTiff },
    ]);
    const iccRes = validateAndSanitizeHomeImage(transparentIccVp8l, "image/webp");
    expect(iccRes.ok).toBe(true);
    if (!iccRes.ok) return;
    const iccVp8x = extractWebpChunk(iccRes.data, "VP8X");
    expect(iccVp8x).not.toBeNull();
    expect(iccVp8x![0]).toBe(0x20 | 0x10 | 0x08);
    expect(extractWebpChunk(iccRes.data, "ICCP")).not.toBeNull();
    expect(validateAndSanitizeHomeImage(iccRes.data, "image/webp")).toMatchObject({
      ok: true,
      strippedMetadata: false,
    });

    // 3) Lossy VP8 + ALPH without VP8X + orientation 6 EXIF -> synthesized VP8X sets Alpha (0x10) + EXIF (0x08).
    const vp8Keyframe = new Uint8Array(12);
    vp8Keyframe[0] = 0x00; // keyframe bit 0 = 0
    vp8Keyframe[3] = 0x9d;
    vp8Keyframe[4] = 0x01;
    vp8Keyframe[5] = 0x2a;
    new DataView(vp8Keyframe.buffer).setUint16(6, 120, true);
    new DataView(vp8Keyframe.buffer).setUint16(8, 90, true);
    const lossyAlpha = makeRawWebp([
      { fourcc: "ALPH", payload: Uint8Array.from([0x00, 0x01, 0x02]) },
      { fourcc: "VP8 ", payload: vp8Keyframe },
      { fourcc: "EXIF", payload: richTiff },
    ]);
    const lossyAlphaRes = validateAndSanitizeHomeImage(lossyAlpha, "image/webp");
    expect(lossyAlphaRes.ok).toBe(true);
    if (!lossyAlphaRes.ok) return;
    expect(extractWebpChunk(lossyAlphaRes.data, "VP8X")![0]).toBe(0x10 | 0x08);

    // 4) Existing animated WebP VP8X preserves animation bit (0x02) while clearing XMP (0x04).
    const animVp8x = new Uint8Array(10);
    animVp8x[0] = 0x02 | 0x04;
    animVp8x[4] = 15; // width = 16
    animVp8x[7] = 15; // height = 16
    const animatedWebp = makeRawWebp([
      { fourcc: "VP8X", payload: animVp8x },
      { fourcc: "ANIM", payload: new Uint8Array(6) },
      { fourcc: "ANMF", payload: new Uint8Array(24) },
      { fourcc: "XMP ", payload: Buffer.from("SECRET_XMP", "utf8") },
    ]);
    const animRes = validateAndSanitizeHomeImage(animatedWebp, "image/webp");
    expect(animRes.ok).toBe(true);
    if (!animRes.ok) return;
    expect(extractWebpChunk(animRes.data, "VP8X")![0]).toBe(0x02);
    expect(extractWebpChunk(animRes.data, "XMP ")).toBeNull();

    // 5) Animated WebP chunks (ANIM/ANMF) without a VP8X canvas header are rejected as MALFORMED.
    const animWithoutVp8x = makeRawWebp([
      { fourcc: "ANIM", payload: new Uint8Array(6) },
      { fourcc: "ANMF", payload: new Uint8Array(24) },
    ]);
    expect(validateAndSanitizeHomeImage(animWithoutVp8x, "image/webp")).toMatchObject({
      ok: false,
      code: "MALFORMED",
    });
    const anmfWithoutVp8x = makeRawWebp([
      { fourcc: "VP8L", payload: makeVp8lPayload(16, 16, false) },
      { fourcc: "ANMF", payload: new Uint8Array(24) },
    ]);
    expect(validateAndSanitizeHomeImage(anmfWithoutVp8x, "image/webp")).toMatchObject({
      ok: false,
      code: "MALFORMED",
    });
  });

  it("permits 4-byte empty APNG fdAT chunks when followed by non-empty fdAT and rejects frames with only empty fdAT", () => {
    const buildCustomApng = (postIdatChunks: Array<{ type: string; data: Uint8Array }>, numFrames = 2) => {
      const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdr = new Uint8Array(13);
      const ihdrView = new DataView(ihdr.buffer);
      ihdrView.setUint32(0, 16, false);
      ihdrView.setUint32(4, 16, false);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const actl = new Uint8Array(8);
      new DataView(actl.buffer).setUint32(0, numFrames, false);
      const fctl0 = new Uint8Array(26);
      const f0View = new DataView(fctl0.buffer);
      f0View.setUint32(0, 0, false);
      f0View.setUint32(4, 16, false);
      f0View.setUint32(8, 16, false);
      f0View.setUint16(20, 1, false);
      f0View.setUint16(22, 10, false);
      return Buffer.concat([
        sig,
        pngChunk("IHDR", ihdr),
        pngChunk("acTL", actl),
        pngChunk("fcTL", fctl0),
        pngChunk("IDAT", Uint8Array.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01])),
        ...postIdatChunks.map((c) => pngChunk(c.type, c.data)),
        pngChunk("IEND", new Uint8Array(0)),
      ]);
    };

    const makeFctl = (seq: number) => {
      const buf = new Uint8Array(26);
      const v = new DataView(buf.buffer);
      v.setUint32(0, seq, false);
      v.setUint32(4, 16, false);
      v.setUint32(8, 16, false);
      v.setUint16(20, 1, false);
      v.setUint16(22, 10, false);
      return buf;
    };
    const makeEmptyFdat = (seq: number) => {
      const buf = new Uint8Array(4);
      new DataView(buf.buffer).setUint32(0, seq, false);
      return buf;
    };
    const makeNonEmptyFdat = (seq: number) => {
      const buf = new Uint8Array(13);
      new DataView(buf.buffer).setUint32(0, seq, false);
      buf.set([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01], 4);
      return buf;
    };

    // Valid: 4-byte empty fdAT (seq 2) followed by non-empty fdAT (seq 3).
    const validSplitFdat = buildCustomApng([
      { type: "fcTL", data: makeFctl(1) },
      { type: "fdAT", data: makeEmptyFdat(2) },
      { type: "fdAT", data: makeNonEmptyFdat(3) },
    ]);
    expect(validateAndSanitizeHomeImage(validSplitFdat, "image/png")).toMatchObject({
      ok: true,
      mimeType: "image/png",
      strippedMetadata: false,
    });

    // Invalid: post-IDAT frame with ONLY a 4-byte empty fdAT before IEND.
    const onlyEmptyFdatBeforeIend = buildCustomApng([
      { type: "fcTL", data: makeFctl(1) },
      { type: "fdAT", data: makeEmptyFdat(2) },
    ]);
    expect(validateAndSanitizeHomeImage(onlyEmptyFdatBeforeIend, "image/png")).toMatchObject({
      ok: false,
      code: "MALFORMED",
    });

    // Invalid: post-IDAT frame with ONLY a 4-byte empty fdAT before the next fcTL.
    const onlyEmptyFdatBeforeNextFctl = buildCustomApng(
      [
        { type: "fcTL", data: makeFctl(1) },
        { type: "fdAT", data: makeEmptyFdat(2) },
        { type: "fcTL", data: makeFctl(3) },
        { type: "fdAT", data: makeNonEmptyFdat(4) },
      ],
      3,
    );
    expect(
      validateAndSanitizeHomeImage(onlyEmptyFdatBeforeNextFctl, "image/png"),
    ).toMatchObject({
      ok: false,
      code: "MALFORMED",
    });

    // Invalid: 3-byte truncated fdAT (missing 4-byte sequence number).
    const shortFdat = buildCustomApng([
      { type: "fcTL", data: makeFctl(1) },
      { type: "fdAT", data: Uint8Array.from([0x00, 0x00, 0x02]) },
    ]);
    expect(validateAndSanitizeHomeImage(shortFdat, "image/png")).toMatchObject({
      ok: false,
      code: "MALFORMED",
    });

    // Empty default-frame IDAT must be rejected across static PNG and 1-/2-frame APNG,
    // while an empty IDAT followed by a non-empty IDAT remains valid.
    const buildIdatCase = (opts: {
      actlFrames?: number;
      idatPayloads: Uint8Array[];
      extraChunks?: Array<{ type: string; data: Uint8Array }>;
    }) => {
      const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdr = new Uint8Array(13);
      const ihdrView = new DataView(ihdr.buffer);
      ihdrView.setUint32(0, 16, false);
      ihdrView.setUint32(4, 16, false);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const parts: Uint8Array[] = [sig, pngChunk("IHDR", ihdr)];
      if (opts.actlFrames !== undefined) {
        const actl = new Uint8Array(8);
        new DataView(actl.buffer).setUint32(0, opts.actlFrames, false);
        parts.push(pngChunk("acTL", actl), pngChunk("fcTL", makeFctl(0)));
      }
      for (const payload of opts.idatPayloads) {
        parts.push(pngChunk("IDAT", payload));
      }
      for (const chunk of opts.extraChunks ?? []) {
        parts.push(pngChunk(chunk.type, chunk.data));
      }
      parts.push(pngChunk("IEND", new Uint8Array(0)));
      return Buffer.concat(parts);
    };

    const validIdatBytes = Uint8Array.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);
    expect(
      validateAndSanitizeHomeImage(
        buildIdatCase({ idatPayloads: [new Uint8Array(0)] }),
        "image/png",
      ),
    ).toMatchObject({ ok: false, code: "MALFORMED" });
    expect(
      validateAndSanitizeHomeImage(
        buildIdatCase({ actlFrames: 1, idatPayloads: [new Uint8Array(0)] }),
        "image/png",
      ),
    ).toMatchObject({ ok: false, code: "MALFORMED" });
    expect(
      validateAndSanitizeHomeImage(
        buildIdatCase({
          actlFrames: 2,
          idatPayloads: [new Uint8Array(0)],
          extraChunks: [
            { type: "fcTL", data: makeFctl(1) },
            { type: "fdAT", data: makeNonEmptyFdat(2) },
          ],
        }),
        "image/png",
      ),
    ).toMatchObject({ ok: false, code: "MALFORMED" });
    expect(
      validateAndSanitizeHomeImage(
        buildIdatCase({
          actlFrames: 2,
          idatPayloads: [new Uint8Array(0), validIdatBytes],
          extraChunks: [
            { type: "fcTL", data: makeFctl(1) },
            { type: "fdAT", data: makeNonEmptyFdat(2) },
          ],
        }),
        "image/png",
      ),
    ).toMatchObject({ ok: true, mimeType: "image/png", strippedMetadata: false });
  });

  it("accepts declared image/apng MIME alias for PNG/APNG bytes and normalizes stored mimeType to image/png", () => {
    expect(isAllowedImageType("image/apng")).toBe(true);
    const apng = makeApng(32, 32, 2);
    const res = validateAndSanitizeHomeImage(apng, "image/apng");
    expect(res).toMatchObject({
      ok: true,
      mimeType: "image/png",
      width: 32,
      height: 32,
    });
    // Non-PNG payloads declared as image/apng must still be rejected.
    expect(validateAndSanitizeHomeImage(makeJpeg(16, 16), "image/apng")).toMatchObject({
      ok: false,
      code: "UNSUPPORTED_TYPE",
    });
  });

  it("strips arbitrary trailing polyglot bytes after JPEG EOI and GIF trailer even when no earlier metadata was present", () => {
    const polyglotTail = Buffer.from("<script>alert(1)</script>PK\x03\x04ZIP_POLYGLOT", "utf8");

    const cleanJpeg = makeJpeg(64, 48);
    const jpegWithTail = Buffer.concat([cleanJpeg, polyglotTail]);
    const jpegResult = validateAndSanitizeHomeImage(jpegWithTail, "image/jpeg");
    expect(jpegResult.ok).toBe(true);
    if (jpegResult.ok) {
      expect(jpegResult.strippedMetadata).toBe(true);
      expect(jpegResult.data.byteLength).toBe(cleanJpeg.byteLength);
      expect(Buffer.from(jpegResult.data).toString("latin1")).not.toContain("ZIP_POLYGLOT");
      expect(validateAndSanitizeHomeImage(jpegResult.data, "image/jpeg")).toMatchObject({
        ok: true,
        strippedMetadata: false,
      });
    }

    const cleanGif = makeGif(32, 32, { frames: 1 });
    const gifWithTail = Buffer.concat([cleanGif, polyglotTail]);
    const gifResult = validateAndSanitizeHomeImage(gifWithTail, "image/gif");
    expect(gifResult.ok).toBe(true);
    if (gifResult.ok) {
      expect(gifResult.strippedMetadata).toBe(true);
      expect(gifResult.data.byteLength).toBe(cleanGif.byteLength);
      expect(Buffer.from(gifResult.data).toString("latin1")).not.toContain("ZIP_POLYGLOT");
      expect(validateAndSanitizeHomeImage(gifResult.data, "image/gif")).toMatchObject({
        ok: true,
        strippedMetadata: false,
      });
    }
  });

  it("drops unknown WebP RIFF chunks via allowlist and enforces MAX_IMAGE_BYTES after VP8X synthesis", () => {
    const withUnknownChunks = makeWebpLossless(16, 16, [
      { fourcc: "JUNK", payload: Buffer.from("ARBITRARY_JUNK_CHUNK_MARKER", "utf8") },
      { fourcc: "INFO", payload: Buffer.from("ARBITRARY_INFO_CHUNK_MARKER", "utf8") },
    ]);
    const sanitized = validateAndSanitizeHomeImage(withUnknownChunks, "image/webp");
    expect(sanitized.ok).toBe(true);
    if (sanitized.ok) {
      expect(sanitized.strippedMetadata).toBe(true);
      const text = Buffer.from(sanitized.data).toString("latin1");
      expect(text).not.toContain("ARBITRARY_JUNK_CHUNK_MARKER");
      expect(text).not.toContain("ARBITRARY_INFO_CHUNK_MARKER");
      expect(validateAndSanitizeHomeImage(sanitized.data, "image/webp")).toMatchObject({
        ok: true,
        strippedMetadata: false,
      });
    }

    // WebP at exact MAX_IMAGE_BYTES with minimal EXIF orientation (and NO VP8X header)
    // would grow by 18 bytes when synthesizing VP8X and must be rejected as TOO_LARGE.
    const minimalExif = makeRichExifTiff(6, "II", {
      make: "",
      artist: "",
      gps: "",
    });
    const probe = makeWebpLossless(16, 16, [{ fourcc: "EXIF", payload: minimalExif }]);
    const sanitizedProbe = validateAndSanitizeHomeImage(probe, "image/webp");
    expect(sanitizedProbe.ok).toBe(true);
    if (!sanitizedProbe.ok) return;
    const minExifPayload = extractWebpChunk(sanitizedProbe.data, "EXIF")!;
    const vp8lPayload = extractWebpChunk(makeWebpLossless(16, 16), "VP8L")!;
    const buildChunk = (fourcc: string, payload: Uint8Array) => {
      const hdr = Buffer.alloc(8);
      hdr.write(fourcc, 0, "ascii");
      hdr.writeUInt32LE(payload.byteLength, 4);
      const pad = payload.byteLength % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
      return Buffer.concat([hdr, Buffer.from(payload), pad]);
    };
    const vp8lChunk = buildChunk("VP8L", vp8lPayload);
    const exifChunk = buildChunk("EXIF", minExifPayload);
    // 12-byte RIFF header + vp8lChunk + exifChunk + 8-byte ICCP header + iccPayload === MAX_IMAGE_BYTES
    const iccPayloadSize =
      MAX_IMAGE_BYTES - 12 - vp8lChunk.byteLength - exifChunk.byteLength - 8;
    const iccpChunk = buildChunk("ICCP", new Uint8Array(iccPayloadSize));
    const riffHdr = Buffer.alloc(12);
    riffHdr.write("RIFF", 0, "ascii");
    riffHdr.writeUInt32LE(4 + vp8lChunk.byteLength + iccpChunk.byteLength + exifChunk.byteLength, 4);
    riffHdr.write("WEBP", 8, "ascii");
    const atLimitWebp = Buffer.concat([riffHdr, vp8lChunk, iccpChunk, exifChunk]);
    expect(atLimitWebp.byteLength).toBe(MAX_IMAGE_BYTES);
    expect(validateAndSanitizeHomeImage(atLimitWebp, "image/webp")).toMatchObject({
      ok: false,
      code: "TOO_LARGE",
    });
  });
});
