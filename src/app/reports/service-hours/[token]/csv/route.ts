import { trustedClientIp } from "~/server/auth/client-ip";
import { db } from "~/server/db";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";
import { parseSchoolHoursToken } from "~/server/school-hours-link";
import {
  getSchoolHoursRecipientState,
  SchoolHoursRecipientFault,
} from "~/server/school-hours-recipient";
import { parseSchoolHoursRecipientToken } from "~/server/school-hours-recipient-token";
import {
  retrieveSchoolHoursReport,
  schoolHoursCsvResponse,
  schoolHoursResponseHeaders,
  schoolHoursUnavailableResponse,
} from "~/server/school-hours-public";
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

export async function GET(
  request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  return withInFlightRequest(async () => {
    const locale =
      parseSchoolHoursReportLocale(
        new URL(request.url).searchParams.get("lang"),
      ) ?? "en";
    const ip = trustedClientIp(request.headers);
    const ipLimit = rateLimit(`school-hours-recipient:ip:${ip}`, {
      max: READ_IP_MAX,
      windowMs: READ_WINDOW_MS,
    });
    if (!ipLimit.ok)
      return temporaryResponse(429, locale, ipLimit.retryAfterMs);

    const { token } = await params;
    const isRecipientToken = token.startsWith("v2.");
    if (
      isRecipientToken
        ? !parseSchoolHoursRecipientToken(token)
        : !parseSchoolHoursToken(token)
    ) {
      return schoolHoursUnavailableResponse("unavailable", locale);
    }

    const globalLimit = rateLimit("school-hours-recipient:read", {
      max: READ_GLOBAL_MAX,
      windowMs: READ_WINDOW_MS,
    });
    if (!globalLimit.ok)
      return temporaryResponse(429, locale, globalLimit.retryAfterMs);

    if (isRecipientToken) {
      try {
        const state = await getSchoolHoursRecipientState(db, token);
        return schoolHoursCsvResponse(state.report);
      } catch (error) {
        if (error instanceof SchoolHoursRecipientFault)
          return schoolHoursUnavailableResponse(
            error.code === "retired" ? "retired" : "unavailable",
            locale,
          );
        return temporaryResponse(503, locale);
      }
    }
    try {
      const result = await retrieveSchoolHoursReport(db, token);
      return result.status === "ready"
        ? schoolHoursCsvResponse(result.report)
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
