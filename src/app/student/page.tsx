import { Suspense } from "react";
import { redirect } from "next/navigation";
import { pageMetadata } from "~/server/branding-metadata";
import { auth } from "~/server/auth";
import { randomUUID } from "node:crypto";
import { accountPortalAccess } from "~/server/portal-access";
import Link from "next/link";
import { DepartureBanner } from "~/app/_components/school-departure";
import { getTranslations } from "next-intl/server";
import { StudentPortal } from "~/app/_components/student-portal";
import { LegacyParticipation } from "./legacy-participation";
import { LegacyContinuation } from "./legacy-continuation";
import { TuteeNavigation } from "./navigation";
import { StudentWorkspace } from "./student-workspace";
import { TuteeOverview } from "./tutee-overview";
import { TuteeScheduleAvailability } from "./tutee-availability-editor";
import { resolveTuteeView } from "./views";
import { db } from "~/server/db";
import { getActivePeriodOrNull } from "~/server/period";
import { getFeatures } from "~/server/program/features";
import { getPeriodDisplay } from "~/lib/period";
import { messageDestination } from "~/lib/messaging";
import { inTransaction } from "~/server/transactions";
import { readStudentSignupRestriction } from "~/server/student-intake-restriction";
import {
  StudentSignupAction,
  StudentSignupRestrictionFeedback,
  StudentSignupRestrictionProvider,
} from "./signup-restriction";

export const dynamic = "force-dynamic";
/** Keep intake and historical links stable while presenting one focused workspace at a time. */
export async function generateMetadata() {
  return pageMetadata("tuteePortal.title");
}

export default async function StudentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [session, params] = await Promise.all([auth(), searchParams]);
  // Legacy deep links: redirect before resolving the 5-tab tutee workspace (#928).
  if (params.view === "account") redirect("/my-account");
  if (params.view === "messages") {
    redirect(session?.role ? messageDestination(session.role) : "/messages");
  }
  const [t, signup, access, intake, workflows] = await Promise.all([
    getTranslations("tuteePortal"),
    getTranslations("public.signup"),
    session?.user ? accountPortalAccess(session.user.id) : Promise.resolve(null),
    // A read snapshot binds the displayed period and restriction without taking
    // the exclusive period barrier used by signup and refresh writers.
    inTransaction(
      db,
      async (tx) => {
        const [currentPeriod, features, studentSettings, liveAccount] =
          await Promise.all([
            getActivePeriodOrNull(tx),
            getFeatures(tx),
            tx.studentSettings.findUnique({
              where: { id: "program" },
              select: { shareFeedbackWithTutors: true },
            }),
            session?.user
              ? tx.user.findUnique({
                  where: { id: session.user.id },
                  select: {
                    role: true,
                    tutorId: true,
                    tutorAccessRevoked: true,
                  },
                })
              : Promise.resolve(null),
          ]);
        const restriction = session?.user
          ? await readStudentSignupRestriction(
              tx,
              currentPeriod?.termId ?? null,
              session.user.id,
            )
          : null;
        return {
          currentPeriod,
          features,
          restriction,
          liveAccount,
          shareFeedbackWithTutors:
            studentSettings?.shareFeedbackWithTutors ?? false,
        };
      },
      { isolationLevel: "RepeatableRead" },
    ),
    getTranslations("workflows"),
  ]);
  const {
    currentPeriod,
    features,
    restriction,
    liveAccount,
    shareFeedbackWithTutors,
  } = intake;
  const isStaffSupport =
    !!liveAccount &&
    ["HEAD", "ADMIN", "COORDINATOR"].includes(liveAccount.role);
  const canViewTutorSupport =
    !!liveAccount?.tutorId &&
    !liveAccount.tutorAccessRevoked &&
    shareFeedbackWithTutors;
  const feedbackHref = isStaffSupport
    ? "/admin/student-support"
    : canViewTutorSupport
      ? "/student-support"
      : "/student?view=attendance";
  const view = resolveTuteeView(params.view);
  const viewScope = currentPeriod?.termId ?? "no-period";
  const period = currentPeriod
    ? getPeriodDisplay(currentPeriod, features.QUARTER_SYSTEM)
    : null;
  return (
    <StudentSignupRestrictionProvider
      key={viewScope}
      snapshotKey={randomUUID()}
      initialRestriction={{
        intakeTermId: currentPeriod?.termId ?? null,
        blocked: restriction?.blocked ?? false,
        canOpenWorkspace: restriction?.canOpenWorkspace ?? false,
      }}
    >
      {/* Non-sticky Tier-2 masthead mirroring Tutor: title + period + action above flush tabs. */}
      <div className="border-b border-slate-200 bg-slate-50">
        <div className="mx-auto max-w-6xl px-4 pt-5 sm:pt-6 lg:px-6">
          <div className="flex flex-wrap items-end justify-between gap-3 pb-4 sm:pb-5">
            <div className="min-w-0 space-y-1.5">
              <h1 className="page-title">
                {session?.user?.name
                  ? t("welcome", { name: session.user.name })
                  : t("title")}
              </h1>
              {period && (
                <p className="badge-slate">
                  {signup(period.kind, { period: period.label })}
                </p>
              )}
            </div>
            <StudentSignupAction
              initiallyBlocked={restriction?.blocked ?? false}
              departed={access?.departed ?? false}
            />
          </div>
          <Suspense
            fallback={<div className="h-11 lg:h-8" aria-hidden="true" />}
          >
            <TuteeNavigation flush />
          </Suspense>
        </div>
      </div>
      <div className="mx-auto max-w-6xl space-y-5 px-4 py-5 sm:py-6 lg:px-6">
        <DepartureBanner />
        <StudentSignupRestrictionFeedback />
        {(view === "dashboard" || view === "requests") && !access?.departed && (
          <LegacyContinuation key={viewScope} />
        )}
        {view === "dashboard" && <TuteeOverview viewScope={viewScope} />}
        {view === "requests" && (
          <>
            <StudentWorkspace
              viewScope={viewScope}
              quarterBlocked={restriction?.blocked ?? false}
            />
            <LegacyParticipation />
          </>
        )}
        {view === "support" && (
          <section className="card space-y-3 p-5">
            <p className="muted text-sm">{t("supportHelp")}</p>
            <div className="flex flex-wrap items-center gap-3">
              <Link
                href={
                  session?.role ? messageDestination(session.role) : "/messages"
                }
                className="btn-secondary"
              >
                {t("messages")}
              </Link>
              <Link href={feedbackHref} className="btn-secondary">
                {workflows("feedback")}
              </Link>
            </div>
          </section>
        )}
        {(view === "schedule" || view === "attendance" || view === "support") && (
          <StudentPortal key={view} view={view} viewScope={viewScope} />
        )}
        {view === "schedule" && <TuteeScheduleAvailability />}
      </div>
    </StudentSignupRestrictionProvider>
  );
}
