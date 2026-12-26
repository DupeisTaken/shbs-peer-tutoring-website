import { getTranslations } from "next-intl/server";
import { DashboardSkeleton } from "~/app/_components/ui/skeleton";

export default async function TutorLoading() {
  const t = await getTranslations("pageRecovery");
  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="focus-visible:outline-accent-500 min-w-0 focus-visible:outline-2 focus-visible:-outline-offset-2"
    >
      <DashboardSkeleton
        label={t("loadingTitle")}
        showMasthead
        kpiCount={2}
        sectionCount={2}
      />
    </main>
  );
}
