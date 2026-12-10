import { createHash } from "node:crypto";
import { auth } from "~/server/auth";
import { sessionIdentity } from "~/lib/session-identity";
import { withInFlightRequest } from "~/server/shutdown";

function identityEtag(identity: string): string {
  return `"${createHash("sha256").update(identity).digest("hex").slice(0, 12)}"`;
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//, "");
  const expected = normalize(etag);
  return trimmed.split(",").some((candidate) => normalize(candidate) === expected);
}

/** Identity checks must be read-only: an in-flight /api/auth/session response can
 * renew an old JWT cookie after a concurrent sign-out has already cleared it. */
export async function GET(request?: Request) {
  return withInFlightRequest(async () => {
    const identity = sessionIdentity(await auth());
    const etag = identityEtag(identity);
    const headers = {
      "Cache-Control": "private, no-store",
      ETag: etag,
    };
    if (
      request &&
      etagMatches(request.headers.get("if-none-match"), etag)
    ) {
      return new Response(null, { status: 304, headers });
    }
    return Response.json({ identity }, { headers });
  });
}
