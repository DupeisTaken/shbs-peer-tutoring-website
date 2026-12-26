import { getTranslations } from "next-intl/server";
import { DashboardSkeleton } from "~/app/_components/ui/skeleton";

export default async function AdminDashboardLoading() {
  const t = await getTranslations("pageRecovery");
  return (
    <div className="py-2">
      <DashboardSkeleton
        label={t("loadingTitle")}
        kpiCount={3}
        sectionCount={2}
      />
    </div>
  );
}
