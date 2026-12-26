import {
  helpAudiences,
  type HelpHandbookId,
} from "~/lib/help/catalogue";
import { HELP_ACCOUNT_SETUP_HANDBOOK } from "~/lib/help/account-setup-content";
import type { HelpAudience } from "~/lib/help/types";
import { auth } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import { db } from "~/server/db";
import { getHelpAccess } from "~/server/help/access";
import { helpPrivateHeaders } from "~/server/help/assets";
import {
  formatDownloadFilenameStamp,
  renderHelpPdfToStream,
} from "~/server/help/pdf";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Large staff handbooks buffer hundreds of pages in memory while rendering.
// Bound concurrent renders globally and per identity so overlapping downloads cannot exhaust server RAM,
// and reserve at least one render slot for authenticated handbooks.
const MAX_CONCURRENT_PDF_RENDERS = 2;
const MAX_CONCURRENT_PUBLIC_PDF_RENDERS = 1;
const PUBLIC_PDF_WINDOW_MS = 15 * 60_000;
const PUBLIC_PDF_MAX_PER_IP = 30;
const PUBLIC_PDF_MAX_GLOBAL = 60;
const USER_PDF_WINDOW_MS = 15 * 60_000;
const USER_PDF_MAX_PER_USER = 10;
let activePdfRenders = 0;
let activePublicPdfRenders = 0;
const activePdfIdentities = new Set<string>();

function rateLimitedResponse(retryAfterMs: number, isZh: boolean) {
  return new Response(
    isZh
      ? "手册下载请求过于频繁，请稍后重试。"
      : "Too many handbook download requests. Try again later.",
    {
      status: 429,
      headers: {
        ...helpPrivateHeaders,
        "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
      },
    },
  );
}

export async function GET(
  request: Request,
  context: { params: Promise<{ audience: string }> },
) {
  return withInFlightRequest(async () => {
    const { audience } = await context.params;
    const locale = new URL(request.url).searchParams.get("locale") ?? "en";
    const isZh = locale === "zh";
    let acquiredIdentity: string | null = null;
    let acquiredPublicSlot = false;
    try {
      const isPublicHandbook = audience === HELP_ACCOUNT_SETUP_HANDBOOK;
      if (
        (!isPublicHandbook && !helpAudiences.includes(audience as HelpAudience)) ||
        (locale !== "en" && locale !== "zh")
      )
        return new Response("Invalid handbook", {
          status: 400,
          headers: helpPrivateHeaders,
        });
      const ip = trustedClientIp(request.headers);
      const ipLimit = rateLimit(`help-pdf:ip:${ip}`, {
        max: PUBLIC_PDF_MAX_PER_IP,
        windowMs: PUBLIC_PDF_WINDOW_MS,
        namespace: "public-endpoints",
      });
      if (!ipLimit.ok) return rateLimitedResponse(ipLimit.retryAfterMs, isZh);
      const session = await auth();
      const access = await getHelpAccess(session);
      if (
        !isPublicHandbook &&
        !access.downloadableAudiences.includes(audience as HelpAudience)
      )
        return new Response("Forbidden", {
          status: 403,
          headers: helpPrivateHeaders,
        });
      // Only verified, live, non-suspended accounts receive isolated per-user rate limits
      // and the reserved authenticated PDF concurrency slot; downgraded sessions stay in
      // the shared public buckets.
      const authenticatedUserId =
        access.authenticated && session?.user?.id ? session.user.id : null;
      if (authenticatedUserId) {
        const userLimit = rateLimit(`help-pdf:user:${authenticatedUserId}`, {
          max: USER_PDF_MAX_PER_USER,
          windowMs: USER_PDF_WINDOW_MS,
          namespace: "authenticated",
        });
        if (!userLimit.ok)
          return rateLimitedResponse(userLimit.retryAfterMs, isZh);
      } else {
        const globalPublicLimit = rateLimit("help-pdf:public:global", {
          max: PUBLIC_PDF_MAX_GLOBAL,
          windowMs: PUBLIC_PDF_WINDOW_MS,
          namespace: "public-endpoints",
        });
        if (!globalPublicLimit.ok)
          return rateLimitedResponse(globalPublicLimit.retryAfterMs, isZh);
      }
      const isPublicRender = authenticatedUserId === null;
      const renderIdentity = authenticatedUserId
        ? `user:${authenticatedUserId}`
        : `ip:${ip}`;
      if (
        activePdfRenders >= MAX_CONCURRENT_PDF_RENDERS ||
        (isPublicRender &&
          activePublicPdfRenders >= MAX_CONCURRENT_PUBLIC_PDF_RENDERS) ||
        activePdfIdentities.has(renderIdentity)
      )
        return new Response(
          isZh
            ? "另一份手册正在生成中，请稍候重试。"
            : "Another handbook download is currently preparing. Wait a moment and try again.",
          {
            status: 503,
            headers: { ...helpPrivateHeaders, "Retry-After": "5" },
          },
        );
      activePdfRenders++;
      if (isPublicRender) activePublicPdfRenders++;
      activePdfIdentities.add(renderIdentity);
      acquiredIdentity = renderIdentity;
      acquiredPublicSlot = isPublicRender;
      const timeZone = await getProgramTimeZone(db);
      const downloadedAt = new Date();
      const { stream, byteLength } = await renderHelpPdfToStream(
        audience as HelpHandbookId,
        locale,
        downloadedAt,
        timeZone,
      );
      const filenameStamp = formatDownloadFilenameStamp(downloadedAt, timeZone);
      return new Response(stream, {
        headers: {
          ...helpPrivateHeaders,
          "Content-Type": "application/pdf",
          "Content-Length": String(byteLength),
          "Content-Disposition": `attachment; filename="shbs-help-${audience}-${locale}-${filenameStamp}.pdf"`,
        },
      });
    } catch {
      return new Response(
        isZh
          ? "手册暂时无法下载，请返回帮助中心后重试。"
          : "Handbook temporarily unavailable. Return to the Help Center and try again.",
        {
          status: 503,
          headers: helpPrivateHeaders,
        },
      );
    } finally {
      if (acquiredIdentity !== null) {
        activePdfRenders--;
        if (acquiredPublicSlot) activePublicPdfRenders--;
        activePdfIdentities.delete(acquiredIdentity);
      }
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return new Response("Service shutting down", {
        status: 503,
        headers: helpPrivateHeaders,
      });
    }
    throw error;
  });
}
