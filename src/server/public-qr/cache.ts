import { createHash } from "node:crypto";

const MAX_CACHED_PUBLIC_QR_ENTRIES = 16;

type CachedPublicQr = {
  png: Uint8Array;
  etag: string;
};

const publicQrCache = new Map<string, CachedPublicQr>();

export function getCachedPublicQr(key: string): CachedPublicQr | undefined {
  return publicQrCache.get(key);
}

export function setCachedPublicQr(
  key: string,
  png: Uint8Array,
): CachedPublicQr {
  const etag = `"qr-${createHash("sha256").update(png).digest("hex").slice(0, 16)}"`;
  const entry: CachedPublicQr = { png, etag };
  if (publicQrCache.size >= MAX_CACHED_PUBLIC_QR_ENTRIES) {
    const oldest = publicQrCache.keys().next().value;
    if (oldest !== undefined) publicQrCache.delete(oldest);
  }
  publicQrCache.set(key, entry);
  return entry;
}

/** Test-only helper to clear the in-memory QR PNG cache between isolated cases. */
export function resetPublicQrCacheForTest(): void {
  publicQrCache.clear();
}
