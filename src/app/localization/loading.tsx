import { getTranslations } from "next-intl/server";
import { TableSkeleton } from "~/app/_components/ui/skeleton";

export default async function LocalizationLoading() {
  const t = await getTranslations("pageRecovery");
  return (
    <div className="mx-auto max-w-6xl px-4 py-6 lg:px-6">
      <TableSkeleton
        label={t("loadingTitle")}
        showHeader
        showToolbar
        rows={6}
        columns={4}
      />
    </div>
  );
}
