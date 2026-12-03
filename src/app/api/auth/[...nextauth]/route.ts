import { NextRequest } from "next/server";
import { handlers } from "~/server/auth";
import { readBoundedRequestBody } from "~/server/bounded-request-body";
import { withInFlightRequest } from "~/server/shutdown";

const MAX_AUTH_POST_BYTES = 16 * 1024;

function rejectAuthBody(status: number, message: string): Response {
  return Response.json(
    { error: message },
    {
      status,
      headers: { "Cache-Control": "no-store" },
    },
  );
}

export function GET(request: NextRequest) {
  return withInFlightRequest(() => handlers.GET(request));
}

export function POST(request: NextRequest) {
  return withInFlightRequest(async () => {
    const contentLengthRaw = request.headers.get("content-length");
    if (contentLengthRaw !== null) {
      const contentLength = Number(contentLengthRaw);
      if (
        Number.isFinite(contentLength) &&
        contentLength > MAX_AUTH_POST_BYTES
      ) {
        return rejectAuthBody(413, "Request too large");
      }
    }

    let guarded = request;
    if (request.body) {
      const result = await readBoundedRequestBody(request, {
        maxBytes: MAX_AUTH_POST_BYTES,
      });
      if (result.status === "too_large") {
        return rejectAuthBody(413, "Request too large");
      }
      if (result.status === "timeout") {
        return rejectAuthBody(408, "Request timed out");
      }
      if (result.status === "invalid") {
        return rejectAuthBody(400, "Invalid request body");
      }
      guarded = new NextRequest(request.url, {
        method: request.method,
        headers: request.headers,
        body: new Uint8Array(result.body),
      });
    }

    return handlers.POST(guarded);
  });
}
