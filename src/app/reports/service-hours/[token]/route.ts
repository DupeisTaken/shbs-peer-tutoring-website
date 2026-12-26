import { trustedClientIp } from "~/server/auth/client-ip";
import { db } from "~/server/db";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";
import {
  getSchoolHoursRecipientResponse,
  postSchoolHoursRecipientResponse,
} from "~/server/school-hours-recipient-route";
import {
  retrieveSchoolHoursReport,
  schoolHoursHtmlResponse,
  schoolHoursResponseHeaders,
  schoolHoursUnavailableResponse,
} from "~/server/school-hours-public";
import { parseSchoolHoursToken } from "~/server/school-hours-link";
import {
  parseSchoolHoursReportLocale,
  schoolHoursReportText,
  type SchoolHoursReportLocale,
} from "~/server/school-hours-report-locale";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const READ_GLOBAL_MAX = 600;
const READ_IP_MAX = 60;
const READ_WINDOW_MS = 60_000;

function temporaryResponse(
  status: 429 | 503,
  locale: SchoolHoursReportLocale = "en",
  retryAfterMs?: number,
) {
  return new Response(
    `<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${schoolHoursReportText(locale, "Please try again", "请重试")}</title><p>${schoolHoursReportText(locale, "Please try again shortly. Your saved report has not changed.", "请稍后重试，已保存的报告未改变。")}</p></html>`,
    {
      status,
      headers: {
        ...schoolHoursResponseHeaders,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Language": locale,
        ...(retryAfterMs !== undefined
          ? { "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) }
          : {}),
      },
    },
  );
}

function requestLocale(request: Request): SchoolHoursReportLocale {
  try {
    return (
      parseSchoolHoursReportLocale(
        new URL(request.url).searchParams.get("lang"),
      ) ?? "en"
    );
  } catch {
    return "en";
  }
}

/** Bearer access grants this fixed saved report only. No session, redirect,
 * tracking asset or request-Host-derived link is needed. Recipient links add
 * mailbox-bound self-service; a shared legacy token remains read-only. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  return withInFlightRequest(async () => {
    const { token } = await params;
    const locale =
      parseSchoolHoursReportLocale(
        new URL(request.url).searchParams.get("lang"),
      ) ?? "en";
    if (token.startsWith("v2."))
      return getSchoolHoursRecipientResponse(request, token);
    const ip = trustedClientIp(request.headers);
    const ipLimit = rateLimit(`school-hours-recipient:ip:${ip}`, {
      max: READ_IP_MAX,
      windowMs: READ_WINDOW_MS,
    });
    if (!ipLimit.ok)
      return temporaryResponse(429, locale, ipLimit.retryAfterMs);
    if (!parseSchoolHoursToken(token))
      return schoolHoursUnavailableResponse("unavailable", locale);
    const globalLimit = rateLimit("school-hours-recipient:read", {
      max: READ_GLOBAL_MAX,
      windowMs: READ_WINDOW_MS,
    });
    if (!globalLimit.ok)
      return temporaryResponse(429, locale, globalLimit.retryAfterMs);
    try {
      const result = await retrieveSchoolHoursReport(db, token);
      return result.status === "ready"
        ? schoolHoursHtmlResponse(result.report, token, { locale })
        : schoolHoursUnavailableResponse(result.status, locale);
    } catch {
      return temporaryResponse(503, locale);
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return temporaryResponse(503, requestLocale(request));
    }
    throw error;
  });
}

/** Next otherwise synthesizes HEAD through GET. Never treat it as an opening. */
export async function HEAD(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  return withInFlightRequest(async () => {
    const { token } = await params;
    if (token.startsWith("v2."))
      return getSchoolHoursRecipientResponse(request, token, true);
    const response = await GET(request, { params: Promise.resolve({ token }) });
    return new Response(null, {
      status: response.status,
      headers: response.headers,
    });
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      const response = temporaryResponse(503, requestLocale(request));
      return new Response(null, {
        status: response.status,
        headers: response.headers,
      });
    }
    throw error;
  });
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  return withInFlightRequest(async () => {
    const { token } = await params;
    return postSchoolHoursRecipientResponse(request, token);
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return temporaryResponse(503, requestLocale(request));
    }
    throw error;
  });
}
