import { notFound } from "next/navigation";
import { getMessages } from "next-intl/server";
import { MergedIntlProvider } from "~/i18n/merged-intl-provider";
import { pickAdminClientMessages } from "~/i18n/public-namespaces";
import { UIGallery } from "./gallery";

export const metadata = {
  title: "UI pattern gallery",
  robots: { index: false, follow: false },
};

async function UIGalleryWithAdminMessages() {
  const messages = await getMessages();
  return (
    <MergedIntlProvider messages={pickAdminClientMessages(messages ?? {})}>
      <UIGallery />
    </MergedIntlProvider>
  );
}

/** Synthetic examples belong to development; this gate executes synchronously on the server. */
export default function UIGalleryPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <UIGalleryWithAdminMessages />;
}
