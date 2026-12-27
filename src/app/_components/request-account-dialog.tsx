"use client";

import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { minToHm } from "~/lib/time";
import { formatClientError } from "~/lib/client-error-message";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { ProfileDialog } from "./profile-dialog";
import { ScrollTable, StatePanel } from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { DisclosureSection } from "./ui/disclosure-section";
import { AcademicDetails } from "./academic-profile";
import { DisciplineCardCounts } from "./discipline-slots";
import { NativeDisclosureIcon } from "./icons";
import { ParticipantName } from "./participant-name";
import { SignupSourceBadge } from "./signup-source-badge";
import { useReadOnly } from "./read-only";
import { useSessionAccessDenied } from "./session-view-state";

function utcDayKey(value: Date | string): string {
  return new Date(value).toISOString().slice(0, 10);
}

/**
 * Staff-only account & historical participation popup opened from a request card
 * on `/admin/requests`. Shows account registration / new-vs-returning tenure,
 * historical pairings derived from attendance sessions (each expandable into
 * dated attendance logs), expandable enrollment & standing details, and quick
 * links to the relevant management pages.
 */
export function RequestAccountDialog({
  name,
  surveyId,
  tuteeId,
  onClose,
}: {
  name: string;
  surveyId?: string;
  tuteeId?: string;
  onClose: () => void;
}) {
  const readOnly = useReadOnly();
  const t = useTranslations();
  const ra = useTranslations("requestAccount");
  const format = useFormatter();

  const input = { surveyId, tuteeId };
  const query = api.admin.requestAccountSummary.useQuery(input, {
    enabled: !readOnly && Boolean(surveyId ?? tuteeId),
    refetchOnMount: "always",
  });

  const denied = useSessionAccessDenied({
    ...query,
    denialKey: `request-account:${surveyId ?? ""}:${tuteeId ?? ""}`,
    queryKey: trpcQueryKey(
      api.admin.requestAccountSummary,
      ["admin", "requestAccountSummary"],
      input,
    ),
  });

  if (readOnly) return null;

  const data = denied ? undefined : query.data;
  const hasDisciplineCards = Boolean(data && data.disciplineCards.length > 0);
  const hasRemovals = Boolean(data && data.removals.length > 0);
  const hasDisciplineOrRemovals = hasDisciplineCards || hasRemovals;
  const errorMessage = query.error
    ? formatClientError(query.error, (key) => t(key))
    : t("uiPatterns.loadFailed");

  return (
    <ProfileDialog
      size="default"
      title={ra("title", { name })}
      onClose={onClose}
    >
      <div className="min-w-0 space-y-5 text-sm">
        {denied ? (
          <StatePanel
            kind="denied"
            title={t("managementRecovery.denied", {
              section: t("admin.users.title"),
            })}
          />
        ) : (
          <QueryFeedback
            hasData={data !== undefined}
            loading={query.isLoading}
            error={Boolean(query.error)}
            retrying={query.isFetching}
            loadingTitle={t("common.loading")}
            errorTitle={errorMessage}
            retryLabel={t("uiPatterns.retry")}
            onRetry={() => void query.refetch()}
          />
        )}

        {!denied && data && (
          <>
            {/* 1. Account registration & student tenure overview */}
            <section className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={
                    data.standing.isReturning ? "badge-slate" : "badge-green"
                  }
                >
                  {ra(
                    data.standing.isReturning
                      ? "returningStudent"
                      : "newStudent",
                  )}
                </span>
                <span
                  className={
                    data.account.status === "registered"
                      ? "badge-green"
                      : data.account.status === "setup_pending"
                        ? "badge-amber"
                        : "badge-slate"
                  }
                >
                  {ra(`accountStatus.${data.account.status}`)}
                </span>
                {data.account.suspendedAt && (
                  <span className="badge-red">{ra("suspended")}</span>
                )}
              </div>

              <dl className="grid grid-cols-1 gap-x-5 gap-y-2.5 sm:grid-cols-3">
                <div className="min-w-0">
                  <dt className="text-xs text-slate-500">
                    {ra("registeredLabel")}
                  </dt>
                  <dd className="mt-0.5 font-medium text-slate-900 tabular-nums">
                    {data.account.registeredAt
                      ? format.dateTime(new Date(data.account.registeredAt), {
                          dateStyle: "medium",
                        })
                      : ra("notLinkedYet")}
                  </dd>
                </div>

                <div className="min-w-0">
                  <dt className="text-xs text-slate-500">
                    {ra("accountLabel")}
                  </dt>
                  <dd className="mt-0.5 font-medium break-words text-slate-900">
                    {data.account.username ? (
                      <span translate="no">@{data.account.username}</span>
                    ) : (
                      (data.account.email ?? "—")
                    )}
                    {data.account.username && data.account.email && (
                      <span className="mt-0.5 block text-xs font-normal [overflow-wrap:anywhere] text-slate-500">
                        {data.account.email}
                      </span>
                    )}
                  </dd>
                </div>

                <div className="min-w-0">
                  <dt className="text-xs text-slate-500">
                    {ra("attendanceSummaryLabel")}
                  </dt>
                  <dd className="mt-0.5 font-medium text-slate-900 tabular-nums">
                    {data.standing.totalSessions > 0
                      ? ra("sessionTotals", {
                          total: data.standing.totalSessions,
                          present: data.standing.presentCount,
                        })
                      : ra("noSessionsYet")}
                    {data.standing.priorTermCount > 0 && (
                      <span className="mt-0.5 block text-xs font-normal text-slate-500 tabular-nums">
                        {ra("priorTermsCount", {
                          count: data.standing.priorTermCount,
                        })}
                      </span>
                    )}
                  </dd>
                </div>
              </dl>

              {data.account.status === "unlinked" && (
                <p className="text-xs text-slate-600">
                  {ra(
                    data.account.awaitingConfirmation
                      ? "unlinkedAwaitingHint"
                      : "unlinkedLegacyHint",
                  )}
                </p>
              )}

              {data.account.suspendedAt && (
                <p role="alert" className="text-xs font-medium text-red-700">
                  {t("usersDirectory.restricted")}
                  {data.account.suspendedReason
                    ? ` ${data.account.suspendedReason}`
                    : ""}
                </p>
              )}

              {(data.account.isTutor || data.account.isCrew) && (
                <p className="text-xs text-slate-600">
                  {ra("otherRoles", {
                    roles: [
                      data.account.isTutor
                        ? t("admin.users.roles.TUTOR")
                        : null,
                      data.account.isCrew ? t("admin.users.roles.CREW") : null,
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  })}
                </p>
              )}

              {data.currentPairings.length > 0 && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
                  <span className="font-medium text-slate-700">
                    {ra("currentPairingsLabel")}:
                  </span>
                  {data.currentPairings.map((pairing, index) => (
                    <span
                      key={pairing.id}
                      className="inline-flex items-center gap-1.5"
                    >
                      {index > 0 && (
                        <span aria-hidden="true" className="text-slate-300">
                          ·
                        </span>
                      )}
                      <Link
                        href={`/admin/pairings#${pairing.id}`}
                        className="link inline-flex min-h-11 items-center font-medium lg:min-h-8"
                      >
                        {pairing.subject} (
                        <ParticipantName
                          name={pairing.tutorName}
                          username={pairing.tutorUsername}
                        />
                        )
                      </Link>
                    </span>
                  ))}
                </div>
              )}
            </section>

            {/* 2. Historical pairings derived from attendance sessions */}
            <section className="space-y-2.5 border-t border-slate-200/80 pt-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-900">
                  {ra("historicalPairingsTitle")}
                </h3>
                {data.standing.sessionsTruncated && (
                  <span className="text-xs text-slate-500">
                    {ra("sessionsTruncated")}
                  </span>
                )}
              </div>

              {data.historicalPairings.length === 0 ? (
                <p className="text-slate-600">{ra("noHistoricalPairings")}</p>
              ) : (
                <div className="divide-y divide-slate-200/80 border-y border-slate-200/80">
                  {data.historicalPairings.map((hp) => {
                    const multiDay =
                      utcDayKey(hp.firstSessionDate) !==
                      utcDayKey(hp.lastSessionDate);
                    return (
                      <details key={hp.pairingId} className="group py-2.5">
                        <summary className="focus-visible:ring-focus-ring flex min-h-11 cursor-pointer list-none items-start justify-between gap-3 rounded-md focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-8 [&::-webkit-details-marker]:hidden">
                          <span className="flex min-w-0 items-start gap-2">
                            <span className="mt-1 shrink-0 text-slate-500">
                              <NativeDisclosureIcon />
                            </span>
                            <span className="min-w-0">
                              <span className="font-medium text-slate-900">
                                {hp.subject}
                              </span>
                              <span className="text-slate-600">
                                {" "}
                                ·{" "}
                                <ParticipantName
                                  name={hp.tutorName}
                                  username={hp.tutorUsername}
                                />
                              </span>
                              <span className="mt-0.5 block text-xs text-slate-500 tabular-nums">
                                {hp.termName}
                                {hp.isCurrentTerm
                                  ? ` · ${ra("currentTermTag")}`
                                  : ""}
                                {" · "}
                                {format.dateTime(
                                  new Date(hp.firstSessionDate),
                                  {
                                    dateStyle: "medium",
                                    timeZone: "UTC",
                                  },
                                )}
                                {multiDay
                                  ? ` – ${format.dateTime(
                                      new Date(hp.lastSessionDate),
                                      { dateStyle: "medium", timeZone: "UTC" },
                                    )}`
                                  : ""}
                              </span>
                            </span>
                          </span>
                          <span className="shrink-0 text-end text-xs text-slate-600 tabular-nums">
                            <span className="block font-medium text-slate-900">
                              {ra("pairingSessionsCount", {
                                count: hp.totalSessions,
                              })}
                            </span>
                            <span>
                              {ra("pairingAttendanceBreakdown", {
                                present: hp.presentCount,
                                excused: hp.excusedCount,
                                unexcused: hp.unexcusedCount,
                              })}
                            </span>
                          </span>
                        </summary>

                        <div className="mt-2.5 space-y-2 sm:ps-5">
                          {hp.isCurrentTerm && (
                            <p className="text-xs">
                              <Link
                                href={`/admin/pairings#${hp.pairingId}`}
                                className="link inline-flex min-h-11 items-center font-medium lg:min-h-8"
                              >
                                {ra("openPairingLink")}
                              </Link>
                            </p>
                          )}
                          <ScrollTable
                            label={`${hp.subject} · ${hp.termName}`}
                            hint={t("uiPatterns.scrollTable")}
                          >
                            <table
                              aria-label={`${hp.subject} · ${hp.termName}`}
                              className="w-full text-start text-xs"
                            >
                              <thead>
                                <tr className="border-b border-slate-200 text-slate-500">
                                  <th
                                    scope="col"
                                    className="py-1.5 pe-3 text-start font-medium"
                                  >
                                    {t("tuteeHistory.date")}
                                  </th>
                                  <th
                                    scope="col"
                                    className="py-1.5 pe-3 text-start font-medium"
                                  >
                                    {ra("timeColumn")}
                                  </th>
                                  <th
                                    scope="col"
                                    className="py-1.5 text-start font-medium"
                                  >
                                    {t("tuteeHistory.attendance")}
                                  </th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {hp.sessions.map((session, sessionIndex) => (
                                  <tr key={`${session.id}:${sessionIndex}`}>
                                    <td className="py-1.5 pe-3 whitespace-nowrap text-slate-800 tabular-nums">
                                      {format.dateTime(new Date(session.date), {
                                        dateStyle: "medium",
                                        timeZone: "UTC",
                                      })}
                                    </td>
                                    <td className="py-1.5 pe-3 whitespace-nowrap text-slate-600 tabular-nums">
                                      {minToHm(session.startMin)}–
                                      {minToHm(session.endMin)}
                                    </td>
                                    <td className="py-1.5 text-slate-800">
                                      <span
                                        className={
                                          session.status === "PRESENT"
                                            ? "font-medium text-green-800"
                                            : session.status ===
                                                "UNEXCUSED_ABSENT"
                                              ? "font-medium text-red-700"
                                              : "text-amber-800"
                                        }
                                      >
                                        {t(
                                          `tuteeHistory.attendance_${session.status}`,
                                        )}
                                      </span>
                                      {session.absenceReason?.trim() && (
                                        <span className="mt-0.5 block break-words text-slate-500">
                                          {session.absenceReason}
                                        </span>
                                      )}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </ScrollTable>
                        </div>
                      </details>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 3. Expandable participation details */}
            <section className="space-y-2.5 border-t border-slate-200/80 pt-4">
              <h3 className="text-sm font-semibold text-slate-900">
                {ra("participationDetailsTitle")}
              </h3>

              <DisclosureSection
                title={ra("enrollmentsSectionTitle", {
                  count: data.enrollments.length,
                })}
                lifetime="lazy"
              >
                <div className="space-y-3 text-xs">
                  {data.account.academic && (
                    <div className="space-y-1 border-b border-slate-200/80 pb-2.5">
                      <p className="font-medium text-slate-700">
                        {t("tuteeHistory.currentAcademics")}
                      </p>
                      <AcademicDetails academic={data.account.academic} />
                    </div>
                  )}
                  {data.enrollments.length === 0 ? (
                    <p className="text-slate-600">{ra("noEnrollments")}</p>
                  ) : (
                    <ul className="divide-y divide-slate-200/70">
                      {data.enrollments.map((enrollment) => (
                        <li
                          key={enrollment.id}
                          className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
                        >
                          <div className="min-w-0 space-y-0.5">
                            <p className="font-medium text-slate-900">
                              {enrollment.termName ??
                                t("tuteeHistory.periodUnknown")}
                              {enrollment.gradeLevel
                                ? ` · ${t("admin.requests.grade", {
                                    grade: enrollment.gradeLevel,
                                  })}`
                                : ""}
                            </p>
                            <p className="text-slate-500 tabular-nums">
                              {format.dateTime(
                                new Date(enrollment.submittedAt),
                                { dateStyle: "medium" },
                              )}
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <SignupSourceBadge
                              source={enrollment.signupSource}
                            />
                            <span
                              className={
                                enrollment.status === "ACTIVE"
                                  ? "badge-green"
                                  : enrollment.status === "PENDING"
                                    ? "badge-amber"
                                    : "badge-slate"
                              }
                            >
                              {t(`admin.tutees.status.${enrollment.status}`)}
                            </span>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </DisclosureSection>

              {hasDisciplineOrRemovals ? (
                <DisclosureSection
                  title={ra("standingSectionTitle", {
                    cards:
                      data.standing.validYellowCards +
                      data.standing.validRedCards,
                    removals: data.removals.length,
                  })}
                  lifetime="lazy"
                >
                  <div className="space-y-3 text-xs">
                    {data.disciplineCards.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="flex items-center gap-2 font-medium text-slate-700">
                          <span>{ra("disciplineCardsHeading")}</span>
                          <DisciplineCardCounts
                            red={data.standing.validRedCards}
                            yellow={data.standing.validYellowCards}
                          />
                        </p>
                        <ul className="space-y-1.5">
                          {data.disciplineCards.map((card) => (
                            <li
                              key={card.id}
                              className="flex items-start gap-2 text-slate-700"
                            >
                              <span
                                className={
                                  card.color === "RED"
                                    ? "badge-red shrink-0"
                                    : "badge-amber shrink-0"
                                }
                              >
                                {card.color === "RED"
                                  ? ra("redCard")
                                  : ra("yellowCard")}
                              </span>
                              <span className="min-w-0 break-words">
                                <span className="text-slate-500 tabular-nums">
                                  {format.dateTime(new Date(card.createdAt), {
                                    dateStyle: "medium",
                                  })}
                                </span>
                                {card.reason?.trim() ? ` · ${card.reason}` : ""}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {data.removals.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="font-medium text-slate-700">
                          {ra("withdrawalsHeading")}
                        </p>
                        <ul className="space-y-1.5">
                          {data.removals.map((removal) => (
                            <li
                              key={removal.id}
                              className="space-y-0.5 text-slate-700"
                            >
                              <p className="font-medium">
                                {ra(`removalKind.${removal.kind}`)} ·{" "}
                                {ra(`removalState.${removal.state}`)}
                                {removal.removedPeriodKey
                                  ? ` · ${removal.removedPeriodKey}`
                                  : ""}
                              </p>
                              {removal.reason?.trim() && (
                                <p className="break-words text-slate-600">
                                  {removal.reason}
                                </p>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                </DisclosureSection>
              ) : (
                <p className="text-xs text-slate-600">{ra("cleanStanding")}</p>
              )}
            </section>

            {/* 4. Links to other management pages */}
            <nav
              aria-label={ra("adminLinksLabel")}
              className="space-y-1.5 border-t border-slate-200/80 pt-3.5"
            >
              <p className="text-xs font-medium text-slate-500">
                {ra("adminLinksLabel")}
              </p>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <Link
                  href="/admin/users"
                  className="link inline-flex min-h-11 items-center text-sm font-medium lg:min-h-8"
                >
                  {t("admin.nav.links.usersRoles")}
                </Link>
                <Link
                  href="/admin/tutees"
                  className="link inline-flex min-h-11 items-center text-sm font-medium lg:min-h-8"
                >
                  {t("admin.nav.links.tuteeRoster")}
                </Link>
                <Link
                  href="/admin/pairings"
                  className="link inline-flex min-h-11 items-center text-sm font-medium lg:min-h-8"
                >
                  {t("admin.nav.links.pairings")}
                </Link>
                <Link
                  href="/admin/attendance"
                  className="link inline-flex min-h-11 items-center text-sm font-medium lg:min-h-8"
                >
                  {t("admin.nav.links.attendance")}
                </Link>
                {hasDisciplineCards && (
                  <Link
                    href="/admin/discipline"
                    className="link inline-flex min-h-11 items-center text-sm font-medium lg:min-h-8"
                  >
                    {t("admin.nav.links.tuteeDiscipline")}
                  </Link>
                )}
                {hasRemovals && (
                  <Link
                    href="/admin/tutee-requests"
                    className="link inline-flex min-h-11 items-center text-sm font-medium lg:min-h-8"
                  >
                    {t("admin.nav.links.tuteeRequests")}
                  </Link>
                )}
                <Link
                  href="/admin/history"
                  className="link inline-flex min-h-11 items-center text-sm font-medium lg:min-h-8"
                >
                  {t("admin.nav.links.reports")}
                </Link>
              </div>
            </nav>
          </>
        )}
      </div>
    </ProfileDialog>
  );
}
