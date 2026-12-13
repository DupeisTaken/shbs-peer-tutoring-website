/**
 * Return a `Uint8Array<ArrayBuffer>` view over `bytes` without copying when backed
 * by a standard `ArrayBuffer` (e.g., Node `Buffer` or `Uint8Array`). Avoids the
 * full-buffer copy that `new Uint8Array(buffer)` performs on binary HTTP responses
 * and re-wrapped `Request` bodies.
 */
export function toResponseBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}
