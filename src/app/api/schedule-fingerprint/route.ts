import { TRPCError } from "@trpc/server";
import { auth } from "~/server/auth";
import {
  hasSessionCookie,
  readRequestSessionToken,
} from "~/server/auth/request-token";
import { db } from "~/server/db";
import { withInFlightRequest } from "~/server/shutdown";
import {
  readSchedulePollFingerprint,
  type SchedulePollFingerprint,
} from "~/server/session-planning/poll-fingerprint";

function fingerprintEtag(fp: SchedulePollFingerprint): string {
  return `"${fp.agenda}.${fp.calendar}.${fp.interviews ?? ""}.${fp.meetings ?? ""}"`;
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//, "");
  const expected = normalize(etag);
  return trimmed.split(",").some((candidate) => normalize(candidate) === expected);
}

/**
 * Ultra-lightweight schedule revision fingerprint endpoint with HTTP ETag / 304 Not Modified.
 * Unchanged polls return a 0-byte 304 body while still running full fail-closed live auth,
 * historyAccessRevision, and role checks inside one single-SQL materialized CTE.
 */
export async function GET(request: Request) {
  return withInFlightRequest(async () => {
    let actor:
      | {
          id: string;
          tutorId?: string | null;
          historyAccessRevision?: number | null;
          sessionVersion?: number | null;
        }
      | null = null;
    if (hasSessionCookie(request)) {
      const token = await readRequestSessionToken(request);
      if (!token?.sub || !Number.isSafeInteger(token.sessionVersion)) {
        return new Response(null, {
          status: 401,
          headers: { "Cache-Control": "private, no-store" },
        });
      }
      actor = {
        id: token.sub,
        tutorId: token.tutorId ?? null,
        historyAccessRevision: token.historyAccessRevision ?? 0,
        sessionVersion: token.sessionVersion,
      };
    } else {
      const session = await auth();
      if (!session?.user) {
        return new Response(null, {
          status: 401,
          headers: { "Cache-Control": "private, no-store" },
        });
      }
      actor = {
        id: session.user.id,
        tutorId: session.tutorId,
        historyAccessRevision: session.historyAccessRevision,
      };
    }
    const { searchParams } = new URL(request.url);
    const roleParam = searchParams.get("role");
    if (roleParam !== "tutor" && roleParam !== "tutee") {
      return Response.json(
        { error: "Invalid role." },
        { status: 400, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    try {
      const fp = await readSchedulePollFingerprint(db, actor, {
        role: roleParam,
        includeRecurringSchedule: searchParams.get("r") === "1",
        includeInterviews: searchParams.get("i") === "1",
        includeMeetings: searchParams.get("m") === "1",
      });
      const etag = fingerprintEtag(fp);
      const headers = {
        "Cache-Control": "private, no-store",
        ETag: etag,
      };
      if (etagMatches(request.headers.get("if-none-match"), etag)) {
        return new Response(null, { status: 304, headers });
      }
      return Response.json(
        {
          a: fp.agenda,
          c: fp.calendar,
          ...(fp.interviews !== undefined ? { i: fp.interviews } : {}),
          ...(fp.meetings !== undefined ? { m: fp.meetings } : {}),
        },
        { headers },
      );
    } catch (error) {
      if (error instanceof TRPCError) {
        const status =
          error.code === "UNAUTHORIZED"
            ? 401
            : error.code === "FORBIDDEN"
              ? 403
              : 400;
        return new Response(null, {
          status,
          headers: { "Cache-Control": "private, no-store" },
        });
      }
      throw error;
    }
  });
}
