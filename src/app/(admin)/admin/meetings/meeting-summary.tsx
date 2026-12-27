"use client";

import { useFormatter, useTranslations } from "next-intl";
import {
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";
import {
  SummaryTable,
  TableActions,
  TableDetails,
} from "~/app/_components/ui/summary-table";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { compareLocaleStrings } from "~/lib/locale-collator";
import { resolveEffectiveMeetingStatus } from "~/lib/meeting-quarter";
import type { MeetingRecord, TutorOption } from "./meeting-types";

/** Visible legend explaining localized attendance codes in every meeting view. */
export function AttendanceCodeLegend({
  className = "",
}: {
  className?: string;
}) {
  const t = useTranslations();
  return (
    <p
      className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 ${className}`.trim()}
    >
      <span>
        <strong className="font-semibold text-green-700">
          {t("admin.meetings.codes.present")}
        </strong>
        : {t("admin.meetings.status.present")}
      </span>
      <span>
        <strong className="font-semibold text-amber-700">
          {t("admin.meetings.codes.excusedAbsent")}
        </strong>
        : {t("admin.meetings.status.excusedAbsent")}
      </span>
      <span>
        <strong className="font-semibold text-red-700">
          {t("admin.meetings.codes.unexcusedAbsent")}
        </strong>
        : {t("admin.meetings.status.unexcusedAbsent")}
      </span>
      <span>
        <strong className="font-semibold text-slate-700">
          {t("admin.meetings.codes.exempt")}
        </strong>
        : {t("admin.meetings.status.exempt")}
      </span>
    </p>
  );
}

/** Per-tutor attendance tally for the supplied period (present / excused / unexcused), worst first.
 *  Shown beside the meetings list so coordinators can spot patterns at a glance. */
export function TutorMeetingStats({
  meetings,
  tutors,
  now,
}: {
  meetings: MeetingRecord[];
  tutors: TutorOption[];
  now: Date;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const tally = new Map<
    string,
    { present: number; excused: number; unexcused: number }
  >();
  for (const m of meetings) {
    for (const a of m.attendances) {
      const e = tally.get(a.tutorId) ?? {
        present: 0,
        excused: 0,
        unexcused: 0,
      };
      if (a.status === "PRESENT") e.present++;
      else if (a.status === "EXCUSED_ABSENT") e.excused++;
      else if (a.status === "UNEXCUSED_ABSENT") e.unexcused++;
      tally.set(a.tutorId, e);
    }
  }
  const rows = tutors
    .map((tu) => ({
      ...tu,
      ...(tally.get(tu.id) ?? { present: 0, excused: 0, unexcused: 0 }),
    }))
    .filter((r) => r.present + r.excused + r.unexcused > 0)
    .sort(
      (a, b) =>
        b.unexcused - a.unexcused ||
        b.excused - a.excused ||
        compareLocaleStrings(a.englishName, b.englishName, locale),
    );

  return (
    <div className="card min-w-0 overflow-hidden">
      <div className="border-b border-slate-100 px-4 py-3 sm:px-5">
        <h2 className="section-title">{t("admin.meetings.stats.title")}</h2>
        <p className="muted mt-0.5 text-xs">{t("admin.meetings.stats.help")}</p>
        <AttendanceCodeLegend className="mt-2" />
      </div>
      {rows.length === 0 ? (
        <p className="muted px-4 py-6 text-sm sm:px-5">
          {t("admin.meetings.stats.empty")}
        </p>
      ) : (
        <SummaryTable sortable label={t("admin.meetings.stats.title")}>
          <thead>
            <tr>
              <th>{t("admin.meetings.stats.tutor")}</th>
              <th className="!px-2 text-end">
                <abbr
                  title={t("admin.meetings.status.present")}
                  aria-hidden="true"
                >
                  {t("admin.meetings.codes.present")}
                </abbr>
                <span className="sr-only">
                  {t("admin.meetings.status.present")}
                </span>
              </th>
              <th className="!px-2 text-end">
                <abbr
                  title={t("admin.meetings.status.excusedAbsent")}
                  aria-hidden="true"
                >
                  {t("admin.meetings.codes.excusedAbsent")}
                </abbr>
                <span className="sr-only">
                  {t("admin.meetings.status.excusedAbsent")}
                </span>
              </th>
              <th className="!px-2 text-end">
                <abbr
                  title={t("admin.meetings.status.unexcusedAbsent")}
                  aria-hidden="true"
                >
                  {t("admin.meetings.codes.unexcusedAbsent")}
                </abbr>
                <span className="sr-only">
                  {t("admin.meetings.status.unexcusedAbsent")}
                </span>
              </th>
              <th scope="col" className="table-actions-heading">
                {t("tablePatterns.actions")}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="text-slate-700">
                <td
                  data-sort-value={participantNameLabel(
                    r.englishName,
                    r.username,
                    "",
                  )}
                  className="font-medium text-slate-700"
                >
                  <ParticipantName name={r.englishName} username={r.username} />
                  {!r.active && (
                    <span className="badge-slate ms-2">
                      {t("admin.summary.inactive")}
                    </span>
                  )}
                </td>
                <td className="!px-2 text-end tabular-nums text-green-700">
                  {r.present}
                </td>
                <td
                  className={`!px-2 text-end tabular-nums ${r.excused > 0 ? "text-amber-700" : "text-slate-600"}`}
                >
                  {r.excused}
                </td>
                <td
                  className={`!px-2 text-end font-semibold tabular-nums ${
                    r.unexcused > 0 ? "text-red-700" : "text-slate-600"
                  }`}
                >
                  {r.unexcused}
                </td>
                <TableActions>
                  <TableDetails
                    longReader
                    title={participantNameLabel(
                      r.englishName,
                      r.username,
                      t("participantNames.unnamed"),
                    )}
                  >
                    <MeetingRecordDetails
                      meetings={meetings}
                      tutor={r}
                      now={now}
                    />
                  </TableDetails>
                </TableActions>
              </tr>
            ))}
          </tbody>
        </SummaryTable>
      )}
    </div>
  );
}

/** Recorded evidence takes precedence over today's membership. Active tutors who
 *  did not yet have an account when a meeting occurred show as Exempt. */
export function MeetingSummary({
  id,
  meetings,
  tutors,
  now,
}: {
  id?: string;
  meetings: MeetingRecord[];
  tutors: TutorOption[];
  now: Date;
}) {
  const programFormat = useFormatter();
  const t = useTranslations();
  const byMeeting = new Map<string, Map<string, string>>();
  for (const m of meetings) {
    const inner = new Map<string, string>();
    for (const a of m.attendances) inner.set(a.tutorId, a.status);
    byMeeting.set(m.id, inner);
  }

  const cell = (
    status: string | undefined,
    autoExemptReason: "inactive" | "no_account_at_meeting" | null,
  ) => {
    switch (status) {
      case "EXEMPT": {
        const label =
          autoExemptReason === "no_account_at_meeting"
            ? `${t("admin.meetings.status.exempt")} · ${t("admin.meetings.exemptNoAccount")}`
            : t("admin.meetings.status.exempt");
        return {
          text: t("admin.meetings.codes.exempt"),
          cls: "text-slate-600",
          title: label,
          label,
        };
      }
      case "PRESENT": {
        const label = t("admin.meetings.status.present");
        return {
          text: t("admin.meetings.codes.present"),
          cls: "text-green-700",
          title: label,
          label,
        };
      }
      case "EXCUSED_ABSENT": {
        const label = t("admin.meetings.status.excusedAbsent");
        return {
          text: t("admin.meetings.codes.excusedAbsent"),
          cls: "text-amber-700",
          title: label,
          label,
        };
      }
      case "UNEXCUSED_ABSENT": {
        const label = t("admin.meetings.status.unexcusedAbsent");
        return {
          text: t("admin.meetings.codes.unexcusedAbsent"),
          cls: "text-red-700",
          title: label,
          label,
        };
      }
      default: {
        const label = t("auditEventDetails.notRecorded");
        return { text: "·", cls: "text-slate-600", title: label, label };
      }
    }
  };

  return (
    <div id={id} className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3 sm:px-5">
        <h3 className="section-title">{t("admin.meetings.summary.title")}</h3>
        <AttendanceCodeLegend />
      </div>
      <SummaryTable sortable label={t("admin.meetings.summary.show")}>
        <thead>
          <tr>
            <th className="table-sticky-start">
              {t("admin.meetings.summary.tutor")}
            </th>
            {meetings.map((m) => (
              <th
                key={m.id}
                className="text-center whitespace-nowrap"
                title={m.title}
              >
                {programFormat.dateTime(new Date(m.date), {
                  dateStyle: "medium",
                })}
              </th>
            ))}
            <th scope="col" className="table-actions-heading">
              {t("tablePatterns.actions")}
            </th>
          </tr>
        </thead>
        <tbody>
          {tutors.map((tu) => (
            <tr key={tu.id} className="text-slate-700">
              <th
                data-sort-value={participantNameLabel(
                  tu.englishName,
                  tu.username,
                  "",
                )}
                scope="row"
                className="table-sticky-start font-medium text-slate-700"
              >
                <span className="table-sticky-start-inner">
                  <ParticipantName
                    name={tu.englishName}
                    username={tu.username}
                  />
                  {!tu.active && (
                    <span className="badge-slate ms-2">
                      {t("admin.summary.inactive")}
                    </span>
                  )}
                </span>
              </th>
              {meetings.map((m) => {
                const effective = resolveEffectiveMeetingStatus(
                  byMeeting.get(m.id)?.get(tu.id),
                  tu,
                  m.date,
                  now,
                );
                const c = cell(effective.status, effective.autoExemptReason);
                return (
                  <td
                    key={m.id}
                    className={`text-center text-xs font-semibold ${c.cls}`}
                    title={c.title}
                  >
                    <span aria-hidden="true">{c.text}</span>
                    <span className="sr-only">{c.label}</span>
                  </td>
                );
              })}
              <TableActions>
                <TableDetails
                  longReader
                  title={participantNameLabel(
                    tu.englishName,
                    tu.username,
                    t("participantNames.unnamed"),
                  )}
                >
                  <MeetingRecordDetails
                    meetings={meetings}
                    tutor={tu}
                    now={now}
                  />
                </TableDetails>
              </TableActions>
            </tr>
          ))}
          {(meetings.length === 0 || tutors.length === 0) && (
            <tr>
              <td colSpan={meetings.length + 2} className="text-slate-500">
                {t("admin.meetings.summary.noMeetings")}
              </td>
            </tr>
          )}
        </tbody>
      </SummaryTable>
    </div>
  );
}

/** Full titles, dates and recorded absence reasons live behind the row's detail link. */
function MeetingRecordDetails({
  meetings,
  tutor,
  now,
}: {
  meetings: MeetingRecord[];
  tutor: TutorOption;
  now: Date;
}) {
  const t = useTranslations();
  const format = useFormatter();
  const statusKeys: Record<string, string> = {
    PRESENT: "admin.meetings.status.present",
    EXCUSED_ABSENT: "admin.meetings.status.excusedAbsent",
    UNEXCUSED_ABSENT: "admin.meetings.status.unexcusedAbsent",
    EXEMPT: "admin.meetings.exempt",
  };
  return (
    <ul className="space-y-4">
      {meetings.map((meeting) => {
        const record = meeting.attendances.find(
          (entry) => entry.tutorId === tutor.id,
        );
        const effective = resolveEffectiveMeetingStatus(
          record?.status,
          tutor,
          meeting.date,
          now,
        );
        const status = effective.status ?? "";
        return (
          <li
            key={meeting.id}
            className="space-y-1 border-b border-slate-100 pb-3 last:border-0"
          >
            <h3 className="font-semibold text-slate-900">{meeting.title}</h3>
            <p className="text-slate-600">
              {format.dateTime(new Date(meeting.date), {
                dateStyle: "full",
                timeStyle: "short",
              })}
            </p>
            <p className="flex flex-wrap items-center gap-2">
              <span>{statusKeys[status] ? t(statusKeys[status]) : "—"}</span>
              {effective.autoExemptReason === "no_account_at_meeting" && (
                <span className="badge-slate">
                  {t("admin.meetings.exemptNoAccount")}
                </span>
              )}
            </p>
            {record?.reason && (
              <p>
                <span className="font-medium">
                  {t("tablePatterns.reason")}:{" "}
                </span>
                {record.reason}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
