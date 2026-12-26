import { getTranslations } from "next-intl/server";
import { TableSkeleton } from "~/app/_components/ui/skeleton";

export default async function AdminLoading() {
  const t = await getTranslations("pageRecovery");
  return (
    <div className="py-2">
      <TableSkeleton
        label={t("loadingTitle")}
        showHeader
        showToolbar
        rows={6}
        columns={5}
      />
    </div>
  );
}
