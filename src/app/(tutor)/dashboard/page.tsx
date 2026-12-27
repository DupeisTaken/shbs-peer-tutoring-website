import { DepartureBanner } from "~/app/_components/school-departure";
import { PolicyConsent } from "~/app/_components/policy-consent";
import Link from "next/link";

import { requireTutorPageActor } from "~/server/auth/page-guards";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";
import { api } from "~/trpc/server";
import { AnnouncementsBanner } from "~/app/(tutor)/_components/announcements-banner";
import { TimeAvailability } from "~/app/(tutor)/_components/time-availability";
import { TutorPairings } from "~/app/(tutor)/_components/tutor-pairings";
import { MyInterviews } from "~/app/(tutor)/_components/my-interviews";
import { TutorActivation } from "~/app/(tutor)/_components/tutor-activation";
import { TutorDiscipline } from "~/app/(tutor)/_components/tutor-discipline";
import { QualificationRequests } from "~/app/(tutor)/_components/qualification-requests";
import { SubjectWillingness } from "~/app/(tutor)/_components/subject-willingness";
import { getTranslations } from "next-intl/server";
import { DashboardTasks } from "~/app/(tutor)/_components/dashboard-tasks";
import { DisclosureSection } from "~/app/_components/ui/disclosure-section";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { SessionPagePosition } from "~/app/_components/session-view-state";

import { TutorWorkspace } from "~/app/(tutor)/_components/tutor-workspace";
import { TutorSchedule } from "~/app/(tutor)/_components/tutor-schedule";
import { TutorRoomSchedule } from "~/app/(tutor)/_components/tutor-room-schedule";
import { ProgramCalendarNotice } from "~/app/_components/program-calendar";
import { SchoolCalendarNotice } from "~/app/_components/school-calendar-notice";
import { PersonalTutorHistory } from "~/app/history/personal-tutor-history";
import { isInterviewChairRole } from "~/lib/interview-chair";
import { formatMonthlyHours } from "~/lib/monthly-hours-format";
import { effectivePreferredMaximum } from "~/lib/tutor-workload";
import { pageMetadata } from "~/server/branding-metadata";

export async function generateMetadata() {
  return pageMetadata("admin.nav.links.dashboard");
}

export default async function TutorDashboard() {
  const { session, actor, access, liveTutorId } = await requireTutorPageActor();

  // Run all independent dashboard SSR reads in a single parallel wave instead of sequential waits.
  const isChairByRole = isInterviewChairRole(actor.role);
  const [
    me,
    t,
    total,
    features,
    interviewAssignmentCount,
    mySubjectsData,
    selectedSlotCount,
    tutorWorkloadRow,
  ] = await Promise.all([
    api.tutor.me(),
    getTranslations(),
    api.tutor.myMonthlyTotal(),
    getFeatures(db),
    isChairByRole
      ? Promise.resolve(0)
      : db.interviewAssignment.count({
          where: { tutorId: liveTutorId },
        }),
    api.subjectAvailability?.mySubjects?.().catch(() => null) ??
      Promise.resolve(null),
    db.tutorAvailability?.count
      ? db.tutorAvailability
          .count({
            where: { tutorId: liveTutorId, slot: { active: true } },
          })
          .catch(() => null)
      : Promise.resolve(null),
    // Read only the tutor's scalar preference columns instead of invoking
    // `api.tutor.workloadPreference()`, which opens a RepeatableRead transaction
    // and scans active-term pairings solely to compute `preferredMaximum`.
    db.tutor?.findUnique
      ? db.tutor
          .findUnique({
            where: { id: liveTutorId },
            select: { status: true, preferredAssignedBlocks: true },
          })
          .catch(() => null)
      : Promise.resolve(null),
  ]);
  const subjectSummary = mySubjectsData
    ? (() => {
        const qualifiedRows = mySubjectsData.rows.filter(
          (row) => row.qualified,
        );
        return {
          qualified: qualifiedRows.length,
          willing: qualifiedRows.filter((row) => row.willing === true).length,
          unwilling: qualifiedRows.filter((row) => row.willing === false)
            .length,
          unknown: qualifiedRows.filter((row) => row.willing === null).length,
        };
      })()
    : null;
  const availabilitySummary =
    selectedSlotCount !== null
      ? {
          selectedSlots: selectedSlotCount,
          preferredMaximum:
            tutorWorkloadRow !== null
              ? effectivePreferredMaximum(
                  tutorWorkloadRow.status,
                  tutorWorkloadRow.preferredAssignedBlocks,
                )
              : undefined,
        }
      : null;

  // Inactive tutors (pending / graduated / opted-out / archived) keep read-only access to their
  // own history — no tutoring actions. Mutations are additionally blocked server-side by
  // `activeTutorProcedure`; this just tailors the UI. PENDING gets the activation prompt instead
  // of the generic read-only banner.
  const inactive = me.status !== "ACTIVE";
  const pending = me.status === "PENDING";

  // Show the unified Interviews tab for Admin/Head chairs and any active tutor with
  // an assigned interview (chair or panelist, current or historical); dated interview
  // appointments also remain accessible in Schedule's My Agenda.
  const showInterviewsWorkspace =
    !inactive &&
    features.INTERVIEWS &&
    (isChairByRole || interviewAssignmentCount > 0);

  return (
    <main id="main-content" tabIndex={-1} className="min-w-0">
      <SessionPagePosition
        id="tutor-dashboard-v1"
        scope={`${me.status}:${total.periodLabel ?? ""}`}
        ready
      />
      <TutorWorkspace
        header={
          <div className="flex flex-col gap-4 pb-4 sm:flex-row sm:items-end sm:justify-between sm:pb-5">
            <div className="min-w-0 space-y-2.5">
              <div>
                <h1 className="page-title">
                  {t("dashboard.greeting", { name: session?.user?.name ?? "" })}
                </h1>
                <p className="muted mt-1 text-sm">{t("dashboard.subtitle")}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Link href="/handbook" className="btn-secondary">
                  {t("tutor.nav.handbook")}
                </Link>
              </div>
            </div>
            {features.SERVICE_HOURS && (
              <section
                aria-label={t("dashboard.hours.title")}
                className="w-full min-w-0 rounded-xl border border-slate-200 bg-white px-4 py-3 text-right shadow-2xs sm:w-72 sm:max-w-full"
              >
                <div className="space-y-0.5 text-xs leading-4 text-slate-600">
                  <h2 className="font-medium tracking-wide uppercase">
                    {t("dashboard.hours.title")}
                  </h2>
                  {total.periodLabel && (
                    <p className="break-words">{total.periodLabel}</p>
                  )}
                </div>
                <p className="mt-1.5 text-4xl leading-none font-bold tracking-tight [overflow-wrap:anywhere] text-slate-900 tabular-nums">
                  {formatMonthlyHours(total.total)}{" "}
                  <span>{t("common.hourUnit")}</span>
                </p>
                {/* Separate terms wrap independently without changing the server's total. */}
                <ul className="mt-2.5 flex flex-wrap justify-end gap-x-4 gap-y-1 border-t border-slate-100 pt-2 text-sm leading-5 text-slate-600 tabular-nums">
                  <li className="[overflow-wrap:anywhere]">
                    {t("tutor.dashboard.hours.earned", {
                      earned: formatMonthlyHours(total.earned),
                    })}
                  </li>
                  {total.extras > 0 && (
                    <li className="[overflow-wrap:anywhere]">
                      {t("tutor.dashboard.hours.extra", {
                        extra: formatMonthlyHours(total.extras),
                      })}
                    </li>
                  )}
                  {total.punishments > 0 && (
                    <li className="[overflow-wrap:anywhere]">
                      {t("tutor.dashboard.hours.penalty", {
                        penalty: formatMonthlyHours(total.punishments),
                      })}
                    </li>
                  )}
                </ul>
              </section>
            )}
          </div>
        }
        notices={
          <>
            {/* Pinned announcements persist; ordinary announcements can be dismissed. */}
            <AnnouncementsBanner />
            <DepartureBanner />
            {!access.departed && (!inactive || pending) && (
              <PolicyConsent slug="tutor-policy" />
            )}
            <TutorActivation pending={pending} />
            {inactive && !pending && (
              <InlineNotice
                tone="warning"
                title={t("tutor.dashboard.inactive.title")}
              >
                <p className="mt-1">
                  {t("tutor.dashboard.inactive.body", {
                    status: t(`tutor.status.${me.status}`),
                  })}
                </p>
                {me.status === "OPTED_OUT" && (
                  <p className="mt-2">
                    {t("tutor.dashboard.inactive.reentryHint")}
                  </p>
                )}
              </InlineNotice>
            )}
          </>
        }
        attention={
          <DashboardTasks
            status={me.status}
            interviewsEnabled={features.INTERVIEWS}
            meetingsEnabled={features.MEETINGS}
            now={new Date()}
            compact
            hasInterviewsTab={showInterviewsWorkspace}
          />
        }
        schedule={
          <div className="space-y-4">
            <TutorSchedule
              active={!inactive}
              departed={access.departed}
              interviewsEnabled={features.INTERVIEWS}
              meetingsEnabled={features.MEETINGS}
              now={new Date()}
              compact
              hasInterviewsTab={showInterviewsWorkspace}
            />
            <section
              id="room-schedule"
              tabIndex={-1}
              className="scroll-mt-6 space-y-3"
            >
              <ProgramCalendarNotice />
              <SchoolCalendarNotice />
              <DisclosureSection
                title={t("dashboard.schedule.title")}
                lifetime="retained"
              >
                <TutorRoomSchedule />
              </DisclosureSection>
            </section>
          </div>
        }
        chair={
          showInterviewsWorkspace ? (
            <div id="chair-interviews" tabIndex={-1} className="scroll-mt-6">
              <MyInterviews audience="all" showEmpty />
            </div>
          ) : undefined
        }
        pairings={
          <div className="space-y-4">
            <section
              id="tutor-pairings"
              tabIndex={-1}
              className="card scroll-mt-6 p-4 sm:p-5"
            >
              <h2 className="section-title">{t("dashboard.pairings.title")}</h2>
              <p className="muted mt-1 mb-2">{t("dashboard.pairings.help")}</p>
              <TutorPairings active={!inactive} />
            </section>

            {!inactive && features.DISCIPLINE && <TutorDiscipline />}
          </div>
        }
        preferences={
          <div className="space-y-4">
            <QualificationRequests
              active={!inactive}
              viewScope={total.periodLabel ?? ""}
            />
            <section
              id="tutor-preferences"
              tabIndex={-1}
              className="scroll-mt-6 space-y-4"
            >
              <SubjectWillingness
                {...(subjectSummary ? { summary: subjectSummary } : {})}
              />
              <TimeAvailability
                active={!inactive}
                {...(availabilitySummary
                  ? { summary: availabilitySummary }
                  : {})}
              />
            </section>
          </div>
        }
        history={
          <section
            id="tutor-history"
            tabIndex={-1}
            className="card scroll-mt-6 p-4 sm:p-5"
          >
            <PersonalTutorHistory />
          </section>
        }
      />
    </main>
  );
}
