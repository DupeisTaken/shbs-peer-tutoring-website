import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BODY_READ_TIMEOUT_MS,
  readBoundedRequestBody,
} from "./bounded-request-body";

function streamRequest(
  stream: ReadableStream<Uint8Array>,
  headers: HeadersInit = {},
): Request {
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  };
  return new Request("https://school.example.test/api/test", init);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("readBoundedRequestBody", () => {
  it("reads streamed chunks up to maxBytes and clears the read timer on completion", async () => {
    vi.useFakeTimers();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("hello "));
        controller.enqueue(new TextEncoder().encode("world"));
        controller.close();
      },
    });
    const result = await readBoundedRequestBody(streamRequest(stream), {
      maxBytes: 11,
    });
    expect(result).toEqual({
      status: "ok",
      body: Buffer.from("hello world", "utf8"),
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fast-rejects Content-Length above maxBytes without acquiring a stream reader", async () => {
    const request = new Request("https://school.example.test/api/test", {
      method: "POST",
      headers: { "Content-Length": "101" },
      body: "small",
    });
    const getReaderSpy = vi.spyOn(request.body!, "getReader");
    const result = await readBoundedRequestBody(request, { maxBytes: 100 });
    expect(result).toEqual({ status: "too_large" });
    expect(getReaderSpy).not.toHaveBeenCalled();
  });

  it("returns too_large on streamed oversize even when reader.cancel() rejects", async () => {
    vi.useFakeTimers();
    const cancel = vi
      .fn()
      .mockRejectedValue(new Error("cancel rejected after client disconnect"));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("界".repeat(10))); // 30 bytes
      },
      cancel,
    });
    const result = await readBoundedRequestBody(
      streamRequest(stream, { "Content-Length": "1" }),
      { maxBytes: 20 },
    );
    expect(result).toEqual({ status: "too_large" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns timeout after the default 5s budget, cancels the stalled stream, and clears timers", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn().mockRejectedValue(new Error("cancel failed"));
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // Intentionally never enqueues or closes (slowloris client).
      },
      cancel,
    });
    const promise = readBoundedRequestBody(streamRequest(stream), {
      maxBytes: 1024,
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_BODY_READ_TIMEOUT_MS - 1);
    expect(cancel).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual({ status: "timeout" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns invalid when the body stream aborts or errors", async () => {
    vi.useFakeTimers();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new DOMException("Stream aborted", "AbortError"));
      },
    });
    const result = await readBoundedRequestBody(streamRequest(stream), {
      maxBytes: 1024,
    });
    expect(result).toEqual({ status: "invalid" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns invalid when request.body is null", async () => {
    const request = new Request("https://school.example.test/api/test", {
      method: "POST",
    });
    await expect(
      readBoundedRequestBody(request, { maxBytes: 1024 }),
    ).resolves.toEqual({ status: "invalid" });
  });
});
