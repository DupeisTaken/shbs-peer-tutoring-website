export const DEFAULT_BODY_READ_TIMEOUT_MS = 5_000;

export type BoundedRequestBodyResult =
  | { status: "ok"; body: Buffer }
  | { status: "too_large" }
  | { status: "timeout" }
  | { status: "invalid" };

export interface ReadBoundedRequestBodyOptions {
  maxBytes: number;
  timeoutMs?: number;
}

/**
 * Read a Request body stream with a strict byte ceiling and read timeout.
 *
 * - Fast-rejects declared `Content-Length > maxBytes` without touching the stream.
 * - Enforces `maxBytes` across actual streamed chunks so chunked or misdeclared
 *   bodies cannot exhaust memory.
 * - Bounds total stream read time with an unref'd timer cleared in `finally`.
 * - Cancels oversized or timed-out streams outside the read `try/catch` so a
 *   rejecting `reader.cancel()` never masks a `413` or `408` outcome as `400`.
 */
export async function readBoundedRequestBody(
  request: Request,
  options: ReadBoundedRequestBodyOptions,
): Promise<BoundedRequestBodyResult> {
  const { maxBytes, timeoutMs = DEFAULT_BODY_READ_TIMEOUT_MS } = options;

  const contentLengthRaw = request.headers.get("content-length");
  if (contentLengthRaw !== null) {
    const contentLength = Number(contentLengthRaw);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { status: "too_large" };
    }
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = request.body?.getReader();
  } catch {
    return { status: "invalid" };
  }
  if (!reader) return { status: "invalid" };

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let tooLarge = false;
  let timedOut = false;
  let streamFailed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve("timeout");
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    while (true) {
      const readPromise = reader.read();
      // Attach a noop rejection handler so cancelling after a timeout never
      // produces an unhandled rejection from the superseded read() promise.
      readPromise.catch(() => undefined);
      const step = await Promise.race([readPromise, timeoutPromise]);
      if (step === "timeout") {
        timedOut = true;
        break;
      }
      if (step.done) break;
      if (!step.value) continue;
      totalBytes += step.value.byteLength;
      if (totalBytes > maxBytes) {
        tooLarge = true;
        break;
      }
      chunks.push(step.value);
    }
  } catch {
    streamFailed = true;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (tooLarge) {
    chunks.length = 0;
    try {
      void reader.cancel().catch(() => undefined);
    } catch {
      // Oversize always yields `too_large` even if stream cancellation throws.
    }
    return { status: "too_large" };
  }

  if (timedOut) {
    chunks.length = 0;
    try {
      void reader.cancel().catch(() => undefined);
    } catch {
      // Timeout always yields `timeout` even if stream cancellation throws.
    }
    return { status: "timeout" };
  }

  if (streamFailed) {
    chunks.length = 0;
    return { status: "invalid" };
  }

  if (chunks.length === 0) {
    return { status: "ok", body: Buffer.alloc(0) };
  }
  if (chunks.length === 1) {
    const only = chunks[0]!;
    chunks.length = 0;
    return {
      status: "ok",
      body: Buffer.from(only.buffer, only.byteOffset, only.byteLength),
    };
  }
  const body = Buffer.concat(chunks, totalBytes);
  chunks.length = 0;
  return { status: "ok", body };
}
