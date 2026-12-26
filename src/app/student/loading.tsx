import { getTranslations } from "next-intl/server";
import { DashboardSkeleton } from "~/app/_components/ui/skeleton";

export default async function StudentLoading() {
  const t = await getTranslations("pageRecovery");
  return (
    <DashboardSkeleton
      label={t("loadingTitle")}
      showMasthead
      kpiCount={2}
      sectionCount={2}
    />
  );
}
