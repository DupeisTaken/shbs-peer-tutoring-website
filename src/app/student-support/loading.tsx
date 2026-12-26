import { getTranslations } from "next-intl/server";
import { CardListSkeleton } from "~/app/_components/ui/skeleton";

export default async function StudentSupportLoading() {
  const t = await getTranslations("pageRecovery");
  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="focus-visible:outline-accent-500 mx-auto max-w-5xl px-4 py-6 focus-visible:outline-2 focus-visible:-outline-offset-2 lg:px-6"
    >
      <CardListSkeleton
        label={t("loadingTitle")}
        showHeader
        showToolbar
        count={3}
      />
    </main>
  );
}
