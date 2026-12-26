import { getTranslations } from "next-intl/server";
import { CardListSkeleton } from "~/app/_components/ui/skeleton";

export default async function PatrolLoading() {
  const t = await getTranslations("pageRecovery");
  return (
    <div className="py-2">
      <CardListSkeleton
        label={t("loadingTitle")}
        showHeader
        count={3}
      />
    </div>
  );
}
