import { pageMetadata } from "~/server/branding-metadata";
import { getTranslations } from "next-intl/server";
import { WorkflowShell } from "~/app/_components/workflow-shell";
import { StudentSupport } from "~/app/_components/student-support";
import { requirePageActor } from "~/server/auth/page-guards";
import { redirect } from "next/navigation";
export async function generateMetadata() {
  return pageMetadata("workflows.support");
}

export default async function Page() {
  const { actor, access, liveTutorId } = await requirePageActor();
  // Preserve opt-in shared feedback for active tutors; staff receive their complete admin shell.
  if (["HEAD", "ADMIN", "COORDINATOR"].includes(actor.role))
    redirect("/admin/student-support");
  const canReadTutorFeedback =
    access.canParticipate &&
    Boolean(liveTutorId) &&
    actor.tutor?.status === "ACTIVE";
  const t = await getTranslations("workflows");
  return (
    <WorkflowShell title={t("support")}>
      <StudentSupport canReadTutorFeedback={canReadTutorFeedback} />
    </WorkflowShell>
  );
}
