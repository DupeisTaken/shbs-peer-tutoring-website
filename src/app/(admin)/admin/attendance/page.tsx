"use client";

import { useEffect, useId, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";

import { api } from "~/trpc/react";
import { formatSchoolHours } from "~/lib/school-hours-format";
import { AttendanceCorrection } from "~/app/_components/attendance-correction";
import {
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";
import { PastTutorsToggle } from "~/app/_components/past-tutors-toggle";
import {
  PatrolCorrections,
  type PatrolViewReadState,
} from "~/app/_components/patrol-corrections";
import { useReadOnly } from "~/app/_components/read-only";
import { SessionRecordDetails } from "~/app/_components/session-record-details";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { Button } from "~/app/_components/ui/button";
import { FilterToolbar, StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { SectionTabs } from "~/app/_components/ui/section-tabs";
import { TableSkeleton } from "~/app/_components/ui/skeleton";
import {
  SummaryTable,
  TableActions,
  TableDetails,
} from "~/app/_components/ui/summary-table";
import {
  ATTENDANCE_PANELS,
  attendancePanelParser,
  attendanceViewParser,
  type AttendancePanel,
  type AttendanceView,
} from "~/lib/management-view-state";
import { REFERENCE_STALE_TIME } from "~/lib/query";
import { viewAccessDenied } from "~/lib/session-view-state";
import { currentMonth } from "~/lib/time";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { visibleTutors } from "~/lib/tutor-visibility";

export default function SubmissionsPage() {
  const programFormat = useFormatter();
  const t = useTranslations();
  const readOnly = useReadOnly();
  const filterId = useId();
  const queryClient = useQueryClient();

  const features = api.program.features.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const featuresReady = features.data !== undefined;
  const crewEnabled = features.data?.CREW === true;

  const [deniedTutors, setDeniedTutors] = useState(false);
  const [deniedSessions, setDeniedSessions] = useState(false);
  const [patrolRead, setPatrolRead] = useState<PatrolViewReadState>({
    ready: false,
    denied: false,
    page: 0,
  });

  const tutors = api.admin.tutors.useQuery(undefined, {
    enabled: !deniedTutors,
  });
  // Live options validate the remembered ID; correction drafts remain private.
  const [view, setView] = useSessionViewState<AttendanceView>({
    id: "attendance-filters-v1",
    initialState: { month: currentMonth(), tutorId: "", showPast: false },
    parse: attendanceViewParser((tutors.data ?? []).map((row) => row.id)),
    restoreReady: tutors.data !== undefined,
    enabled:
      !deniedTutors && !deniedSessions && !viewAccessDenied(tutors.error),
  });
  const { month, tutorId, showPast } = view;
  const setMonth = (month: string) =>
    setView((previous) => ({ ...previous, month }));
  const setTutorId = (tutorId: string) =>
    setView((previous) => ({ ...previous, tutorId }));
  const setShowPast = (showPast: boolean) =>
    setView((previous) => ({ ...previous, showPast }));
  const input = {
    month: month || undefined,
    tutorId: tutorId || undefined,
  };
  const sessions = api.admin.sessions.useQuery(input, {
    enabled: !deniedSessions,
  });
  const tutorAccessDenied =
    tutors.error?.data?.code === "FORBIDDEN" ||
    tutors.error?.data?.code === "UNAUTHORIZED";
  const tutorsHidden = useSessionAccessDenied({
    ...tutors,
    queryKey: trpcQueryKey(api.admin.tutors, ["admin", "tutors"]),
  });
  const sessionsHidden = useSessionAccessDenied({
    ...sessions,
    queryKey: trpcQueryKey(api.admin.sessions, ["admin", "sessions"], input),
    denialKey: "attendance-sessions",
  });

  const availablePanels = ATTENDANCE_PANELS.filter((candidate) =>
    candidate === "submissions"
      ? !tutorsHidden && !sessionsHidden
      : crewEnabled && !patrolRead.denied,
  );
  const [rememberedPanel, setRememberedPanel] =
    useSessionViewState<AttendancePanel>({
      id: "attendance-panel-v1",
      initialState: "submissions",
      parse: attendancePanelParser(availablePanels),
      restoreReady: featuresReady,
      enabled:
        !viewAccessDenied(features.error) &&
        (!featuresReady || (crewEnabled && availablePanels.length > 0)),
    });
  const [recoveryPanel, setRecoveryPanel] = useState<AttendancePanel | null>(
    null,
  );
  const panel: AttendancePanel = crewEnabled
    ? (recoveryPanel ?? rememberedPanel)
    : "submissions";
  const setPanel = (next: AttendancePanel) => {
    if (availablePanels.includes(next)) {
      setRecoveryPanel(null);
      setRememberedPanel(next);
    } else setRecoveryPanel(next);
  };

  const submissionsReady =
    tutors.data !== undefined &&
    sessions.data !== undefined &&
    !tutorsHidden &&
    !sessionsHidden;
  useSessionPageScroll({
    id: "attendance-v1",
    scope:
      panel === "patrols"
        ? `patrols:${patrolRead.page}`
        : JSON.stringify(view),
    ready:
      panel === "patrols"
        ? patrolRead.ready && !patrolRead.denied
        : submissionsReady,
    enabled:
      panel === "patrols"
        ? !patrolRead.denied
        : !tutorsHidden && !sessionsHidden,
  });

  // Bridge denial into the earlier query/view hooks before commit. The feature
  // keeps ownership of its exact-tutor and all-session cache eviction below.
  if (deniedTutors !== tutorsHidden) setDeniedTutors(tutorsHidden);
  if (deniedSessions !== sessionsHidden) setDeniedSessions(sessionsHidden);
  useEffect(() => {
    if (tutorAccessDenied) {
      queryClient.removeQueries({
        queryKey: trpcQueryKey(api.admin.tutors, ["admin", "tutors"]),
        exact: true,
      });
    }
  }, [tutorAccessDenied, queryClient]);
  useEffect(() => {
    if (deniedSessions) {
      queryClient.removeQueries({
        // Clearing saved filters changes the query key; conceal and evict all
        // attendance scopes so another cached month cannot release the denial.
        queryKey: trpcProcedureKey(api.admin.sessions, ["admin", "sessions"]),
        exact: false,
      });
    }
  }, [deniedSessions, queryClient]);

  const submissionsPanel = (
    <div className="space-y-6">
      <FilterToolbar label={t("admin.submissions.title")}>
        <label htmlFor={`${filterId}-month`}>
          <span className="label">{t("admin.submissions.monthLabel")}</span>
          <input
            id={`${filterId}-month`}
            type="month"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            className="input control-compact field-auto min-w-36 lg:min-h-8 lg:py-1"
          />
        </label>
        <label htmlFor={`${filterId}-tutor`}>
          <span className="label">{t("admin.submissions.colTutor")}</span>
          <select
            id={`${filterId}-tutor`}
            value={tutorId}
            onChange={(e) => setTutorId(e.target.value)}
            className="select control-compact field-auto min-w-48 lg:min-h-8 lg:py-1"
            disabled={tutors.data === undefined || tutorsHidden}
          >
            <option value="">{t("admin.submissions.allTutors")}</option>
            {visibleTutors(tutorsHidden ? [] : (tutors.data ?? []), showPast, [
              tutorId,
            ]).map((tutor) => (
              <option key={tutor.id} value={tutor.id}>
                <ParticipantName
                  name={tutor.englishName}
                  username={tutor.username}
                />
              </option>
            ))}
          </select>
        </label>
        <PastTutorsToggle showPast={showPast} onChange={setShowPast} />
      </FilterToolbar>

      {tutorsHidden ? (
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", {
            section: t("admin.submissions.colTutor"),
          })}
          action={
            <Button
              disabled={tutors.isFetching}
              onClick={() => void tutors.refetch()}
            >
              {t("managementRecovery.retry", {
                section: t("admin.submissions.colTutor"),
              })}
            </Button>
          }
        />
      ) : (
        <QueryFeedback
          hasData={tutors.data !== undefined}
          loading={tutors.data === undefined}
          error={!!tutors.error}
          retrying={tutors.isFetching}
          loadingTitle={t("managementRecovery.loading", {
            section: t("admin.submissions.colTutor"),
          })}
          errorTitle={t(
            tutors.data === undefined
              ? "managementRecovery.loadFailed"
              : "managementRecovery.refreshFailed",
            { section: t("admin.submissions.colTutor") },
          )}
          retryLabel={t("managementRecovery.retry", {
            section: t("admin.submissions.colTutor"),
          })}
          onRetry={() => void tutors.refetch()}
        />
      )}
      {sessionsHidden ? (
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", {
            section: t("admin.submissions.title"),
          })}
          action={
            <Button
              disabled={sessions.isFetching}
              onClick={() => void sessions.refetch()}
            >
              {t("managementRecovery.retry", {
                section: t("admin.submissions.title"),
              })}
            </Button>
          }
        />
      ) : (
        <QueryFeedback
          hasData={sessions.data !== undefined}
          loading={false}
          error={!!sessions.error}
          retrying={sessions.isFetching}
          loadingTitle={t("managementRecovery.loading", {
            section: t("admin.submissions.title"),
          })}
          errorTitle={t(
            sessions.data === undefined
              ? "managementRecovery.loadFailed"
              : "managementRecovery.refreshFailed",
            { section: t("admin.submissions.title") },
          )}
          retryLabel={t("managementRecovery.retry", {
            section: t("admin.submissions.title"),
          })}
          onRetry={() => void sessions.refetch()}
        />
      )}

      {!sessionsHidden && sessions.data === undefined && !sessions.error && (
        <TableSkeleton
          label={t("managementRecovery.loading", {
            section: t("admin.submissions.title"),
          })}
          rows={5}
          columns={7}
        />
      )}

      {sessions.data !== undefined && !sessionsHidden && (
        <div className="card">
          <SummaryTable label={t("admin.submissions.title")}>
            <thead>
              <tr>
                <th scope="col">{t("admin.submissions.colDate")}</th>
                <th scope="col">{t("admin.submissions.colTutor")}</th>
                <th scope="col">{t("admin.submissions.colSubject")}</th>
                <th scope="col">{t("admin.submissions.colStatus")}</th>
                <th scope="col">{t("admin.submissions.colTutees")}</th>
                <th scope="col" className="text-right">
                  {t("admin.submissions.colSH")}
                </th>
                <th scope="col" className="table-actions-heading">
                  {t("tablePatterns.actions")}
                </th>
              </tr>
            </thead>
            <tbody>
              {(sessions.data ?? []).map((s) => (
                <tr key={s.id}>
                  {/* Date components must stay together while this table scrolls locally. */}
                  <td className="min-w-28 whitespace-nowrap">
                    {programFormat.dateTime(new Date(s.date), {
                      dateStyle: "medium",
                      timeZone: "UTC",
                    })}
                  </td>
                  <td className="min-w-32">
                    <ParticipantName name={s.tutor.englishName} />
                  </td>
                  <td className="min-w-36">{s.pairing.subject}</td>
                  <td className="min-w-24 text-slate-500">
                    {t(`tutor.attendance.tutorStatusOpt.${s.tutorStatus}`)}
                  </td>
                  <td>{s.tutees.length}</td>
                  <td className="text-right">{formatSchoolHours(s.shCount)}</td>
                  <TableActions>
                    <TableDetails
                      longReader
                      title={`${participantNameLabel(s.tutor.englishName, undefined, t("participantNames.unnamed"))} · ${s.pairing.subject}`}
                    >
                      <SessionRecordDetails session={s} />
                    </TableDetails>
                    {!readOnly &&
                      (!s.mergeGroupId || s.mergeGroupId === s.id) && (
                        <TableDetails
                          label={t("corrections.editAttendance")}
                          title={`${participantNameLabel(s.tutor.englishName, undefined, t("participantNames.unnamed"))} · ${s.pairing.subject}`}
                        >
                          <AttendanceCorrection id={s.id} />
                        </TableDetails>
                      )}
                  </TableActions>
                </tr>
              ))}
              {sessions.data.length === 0 && !sessions.error && (
                <tr>
                  <td colSpan={7}>
                    <StatePanel
                      kind="empty"
                      title={t("admin.submissions.empty")}
                      action={
                        month !== currentMonth() || Boolean(tutorId) || showPast ? (
                          <Button
                            size="compact"
                            onClick={() =>
                              setView({
                                month: currentMonth(),
                                tutorId: "",
                                showPast: false,
                              })
                            }
                          >
                            {t("userMultiFilters.clear")}
                          </Button>
                        ) : undefined
                      }
                    />
                  </td>
                </tr>
              )}
            </tbody>
          </SummaryTable>
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-6">
      <h1 className="page-title">{t("admin.submissions.title")}</h1>

      {crewEnabled ? (
        <SectionTabs
          label={t("admin.submissions.title")}
          value={panel}
          onChange={setPanel}
          items={ATTENDANCE_PANELS.map((value) => ({
            value,
            label: t(`admin.submissions.panels.${value}`),
          }))}
        >
          <div hidden={panel !== "submissions"}>{submissionsPanel}</div>
          <div hidden={panel !== "patrols"}>
            <PatrolCorrections onViewReadState={setPatrolRead} />
          </div>
        </SectionTabs>
      ) : (
        submissionsPanel
      )}
    </div>
  );
}
