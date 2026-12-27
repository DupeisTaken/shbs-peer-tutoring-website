import type { DomainDb } from "~/server/transactions";
import { csvDecimal, toCsv, type CsvCell } from "~/lib/csv";
import { schoolHoursVisibleRows } from "~/lib/school-hours-visibility";
import { schoolHoursPriorEditions } from "~/lib/school-hours-corrections";
import { schoolHoursSnapshotSchema } from "./school-hours-input";
import { publicSchoolHoursReportStyles } from "./school-hours-report-styles";
import {
  schoolHoursReportText,
  type SchoolHoursReportLocale,
} from "./school-hours-report-locale";
import {
  parseSchoolHoursToken,
  schoolHoursTokenMatches,
} from "./school-hours-link";
import {
  escapeSchoolHours,
  renderSchoolHoursContent,
  type SchoolHoursPublicReport,
} from "./school-hours-email";

/** Deliberate allowlist: no participant/source IDs, opening balances, name-part
 * provenance, recipient lists, token metadata or management decisions cross it. */
export function publicSchoolHoursReport(
  snapshot: unknown,
): SchoolHoursPublicReport {
  const parsed = schoolHoursSnapshotSchema.parse(snapshot);
  const visibleRows = schoolHoursVisibleRows(parsed);
  return {
    month: parsed.month,
    revision: parsed.revision,
    generatedAt: parsed.generatedAt,
    timeZone: parsed.timeZone,
    includeStatistics: parsed.includeStatistics,
    ...(parsed.postingPolicy ? { postingPolicy: parsed.postingPolicy } : {}),
    rows: visibleRows.map((row) => ({
      exportName: row.exportName,
      schoolAccountKey: row.schoolAccountKey,
      tutoringChange: row.tutoringChange,
      crewChange: row.crewChange,
      hoursToAdd: row.hoursToAdd,
      monthAmount: row.monthAmount,
      previousEditionAmount: row.previousEditionAmount,
      previousMonthAmount: row.previousMonthAmount,
      monthComparison: row.monthComparison,
      unchanged: row.unchanged,
      priorEditions: row.priorEditions.map((edition) => ({
        revision: edition.revision,
        monthAmount: edition.monthAmount,
        correctionToCurrent: edition.correctionToCurrent,
      })),
      ...(parsed.postingPolicy === "TENTH_HOUR_CARRY" ||
      parsed.postingPolicy === "TENTH_HOUR_CARRY_NONNEGATIVE"
        ? { carryInHours: row.carryInHours, carryOutHours: row.carryOutHours }
        : {}),
    })),
    totals: {
      people: visibleRows.length,
      tutoringChange: parsed.totals.tutoringChange,
      crewChange: parsed.totals.crewChange,
      hoursToAdd: parsed.totals.hoursToAdd,
      monthAmount: parsed.totals.monthAmount,
    },
  };
}

export async function retrieveSchoolHoursReport(
  db: DomainDb,
  token: string,
): Promise<
  | { status: "ready"; report: SchoolHoursPublicReport }
  | { status: "unavailable" | "retired" }
> {
  const parsed = parseSchoolHoursToken(token);
  if (!parsed) return { status: "unavailable" };
  const row = await db.schoolHoursReport.findUnique({
    where: { id: parsed.reportId },
    select: {
      snapshot: true,
      linkVersion: true,
      linkTokenHash: true,
      linkRevokedAt: true,
      supersededById: true,
    },
  });
  if (
    row?.linkVersion !== parsed.linkVersion ||
    !schoolHoursTokenMatches(token, row.linkTokenHash)
  )
    return { status: "unavailable" };
  if (row.linkRevokedAt || row.supersededById) return { status: "retired" };
  return { status: "ready", report: publicSchoolHoursReport(row.snapshot) };
}

export const schoolHoursResponseHeaders = {
  "Cache-Control": "private, no-store, max-age=0, must-revalidate",
  "CDN-Cache-Control": "no-store",
  Pragma: "no-cache",
  Expires: "0",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
} as const;

function htmlDocument(
  title: string,
  content: string,
  referrerPolicy: "no-referrer" | "same-origin" = "no-referrer",
  locale: SchoolHoursReportLocale = "en",
) {
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow,noarchive,nosnippet"><meta name="referrer" content="${referrerPolicy}"><title>${escapeSchoolHours(title)}</title><style>
${publicSchoolHoursReportStyles}
</style></head><body><main>${content}</main></body></html>`;
}

export function schoolHoursUnavailableResponse(
  status: "unavailable" | "retired",
  locale: SchoolHoursReportLocale = "en",
) {
  const title = schoolHoursReportText(
    locale,
    "Report unavailable",
    "报告不可用",
  );
  return new Response(
    htmlDocument(
      title,
      `<h1>${title}</h1><p>${schoolHoursReportText(locale, "This link is invalid, revoked or belongs to an edition that has been replaced. Ask the program team for the latest View Month Report link.", "此链接无效、已撤销或属于已被替代的报告版本。请向项目团队索取最新的查看月度报告链接。")}</p>`,
      "no-referrer",
      locale,
    ),
    {
      status: status === "retired" ? 410 : 404,
      headers: {
        ...schoolHoursResponseHeaders,
        "Content-Security-Policy": `${schoolHoursResponseHeaders["Content-Security-Policy"]}; font-src 'self'`,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Language": locale,
      },
    },
  );
}

export function schoolHoursHtmlResponse(
  report: SchoolHoursPublicReport,
  token: string,
  options: {
    recipientPanel?: string;
    status?: number;
    locale?: SchoolHoursReportLocale;
  } = {},
) {
  const locale = options.locale ?? "en";
  const t = (english: string, chinese: string) =>
    escapeSchoolHours(schoolHoursReportText(locale, english, chinese));
  const path = `/reports/service-hours/${encodeURIComponent(token)}`;
  const download = `/reports/service-hours/${encodeURIComponent(token)}/csv?lang=${locale}`;
  // Language is report navigation only. No session or write is required, and
  // the validated choice travels with all recipient form responses.
  const languages = `<nav class="report-language" aria-label="Language / 语言">${(["en", "zh"] as const).map((value) => `<a href="${escapeSchoolHours(`${path}?lang=${value}`)}" lang="${value}" hreflang="${value}"${locale === value ? ' aria-current="page"' : ""}>${value === "en" ? "English" : "中文"}</a>`).join("")}</nav>`;
  return new Response(
    htmlDocument(
      `${t("School Report", "学校报告")} · ${report.month}`,
      `<header class="report-page-header"><h1>${t("School Report", "学校报告")}</h1><div class="report-actions">${languages}<a class="button" href="${escapeSchoolHours(download)}" rel="noreferrer">${t("Download CSV", "下载 CSV")}</a></div></header>${options.recipientPanel ?? ""}<section class="report-card report-content" aria-label="${t("Saved school report", "已保存的学校报告")}">${renderSchoolHoursContent(report, locale)}</section><p class="privacy">${t("Anyone possessing this link can view this saved report. Share it only with intended school recipients. Report access grants no account or management access.", "任何持有此链接的人均可查看本报告。请仅向预期学校收件人分享；此链接不授予账户或管理权限。")}</p>`,
      options.recipientPanel ? "same-origin" : "no-referrer",
      locale,
    ),
    {
      status: options.status ?? 200,
      headers: {
        ...schoolHoursResponseHeaders,
        "Content-Security-Policy": `${schoolHoursResponseHeaders["Content-Security-Policy"]}; font-src 'self'`,
        ...(options.recipientPanel
          ? {
              // Native forms need their Origin; cross-site referrers still omit
              // the capability, while legacy read-only pages keep no-referrer.
              "Referrer-Policy": "same-origin",
              "Content-Security-Policy": `${schoolHoursResponseHeaders[
                "Content-Security-Policy"
              ].replace(
                "form-action 'none'",
                "form-action 'self'",
              )}; font-src 'self'`,
            }
          : {}),
        "Content-Type": "text/html; charset=utf-8",
        "Content-Language": locale,
      },
    },
  );
}

export function schoolHoursCsv(report: SchoolHoursPublicReport) {
  const nonnegativePolicy =
    report.postingPolicy === "TENTH_HOUR_CARRY_NONNEGATIVE";
  const carryPolicy =
    report.postingPolicy === "TENTH_HOUR_CARRY" || nonnegativePolicy;
  const visibleRows = schoolHoursVisibleRows(report);
  const priorRevisions = [
    ...new Set(
      visibleRows.flatMap((row) =>
        schoolHoursPriorEditions(row, report.revision).map(
          (edition) => edition.revision,
        ),
      ),
    ),
  ].sort((a, b) => a - b);
  const rows: CsvCell[][] = [
    [
      "Report month",
      "Revision",
      "Individual",
      "School account",
      nonnegativePolicy
        ? report.revision > 1
          ? `Correction ONLY if r${report.revision - 1} was last applied (0 = nothing to enter)`
          : "Hours to apply once (0 = nothing to enter)"
        : report.revision > 1
          ? `Correction ONLY if r${report.revision - 1} was last applied (negative = deduct)`
          : "Hours to apply once (negative = deduct)",
      carryPolicy
        ? "Raw tutoring change (hours; not extra credit)"
        : "Tutoring breakdown",
      carryPolicy
        ? "Raw Crew change (hours; not extra credit)"
        : "Crew breakdown",
      "If nothing applied: replacement month amount once (alternative)",
      "Previous edition amount",
      "Unchanged since preceding edition",
      "Previous month amount (informational)",
      "Month comparison (informational)",
      "Application guidance",
      ...priorRevisions.map((revision) =>
        nonnegativePolicy
          ? `Comparison from r${revision}: correction to current amount (choose ONE alternative)`
          : `If last applied r${revision}: correction to apply now (choose ONE alternative)`,
      ),
      ...(carryPolicy
        ? [
            "Carry in (exact hours; informational)",
            "Carry out (exact hours; retained automatically)",
            "Posting policy",
          ]
        : []),
    ],
  ];
  for (const row of visibleRows)
    rows.push([
      report.month,
      report.revision,
      row.exportName,
      row.schoolAccountKey,
      row.hoursToAdd,
      row.tutoringChange,
      row.crewChange,
      row.monthAmount,
      row.previousEditionAmount,
      row.unchanged ? "Yes" : "No",
      row.previousMonthAmount,
      row.monthComparison,
      nonnegativePolicy
        ? report.revision > 1
          ? "Choose only the last applied edition's correction OR the replacement amount if nothing applied. Never add alternatives. If unknown or not listed, ask the program team. A highlighted 0 means nothing to enter now. If an earlier-edition correction is negative, contact the program team before posting."
          : "Apply this individual's amount once. A 0 means nothing to enter now. Raw changes and carry are informational; do not enter them separately."
        : report.revision > 1
          ? "Choose only the last applied edition's correction OR the replacement amount if nothing applied. Never add alternatives. If unknown or not listed, ask the program team."
          : carryPolicy
            ? "Apply this individual's amount once. Raw changes and carry are informational; do not enter them separately."
            : "Apply this individual's amount once; the breakdown is not extra credit.",
      ...priorRevisions.map(
        (revision) =>
          schoolHoursPriorEditions(row, report.revision).find(
            (edition) => edition.revision === revision,
          )?.correctionToCurrent ?? null,
      ),
      ...(carryPolicy
        ? [
            csvDecimal(row.carryInHours),
            csvDecimal(row.carryOutHours),
            nonnegativePolicy
              ? "Post in 0.1 h (6 min) increments. A 0 means nothing to enter now. Carry in + raw changes - posted change = carry out. The full negative balance is retained automatically and automatically offsets future earned hours; never post it separately."
              : "Post in 0.1 h (6 min) increments. Carry in + raw changes - posted change = carry out. Carry is retained automatically; never post it separately.",
          ]
        : []),
    ]);
  return {
    filename: `program-${report.month}-r${report.revision}.csv`,
    content: `\uFEFF${toCsv(rows)}\r\n`,
  };
}
export function schoolHoursCsvResponse(report: SchoolHoursPublicReport) {
  const csv = schoolHoursCsv(report);
  return new Response(csv.content, {
    headers: {
      ...schoolHoursResponseHeaders,
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${csv.filename}"`,
    },
  });
}
