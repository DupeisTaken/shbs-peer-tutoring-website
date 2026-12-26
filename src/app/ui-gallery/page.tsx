import { notFound } from "next/navigation";
import { getMessages } from "next-intl/server";
import { MergedIntlProvider } from "~/i18n/merged-intl-provider";
import { pickAdminClientMessages } from "~/i18n/public-namespaces";

export const metadata = {
  title: "UI pattern gallery",
  robots: { index: false, follow: false },
};

async function UIGalleryWithAdminMessages() {
  // Keep `./gallery` inside a positive compile-time non-production branch so
  // Turbopack/SWC dead-code-eliminates the dev-only gallery and its bundled
  // message catalogs from production builds.
  if (process.env.NODE_ENV !== "production") {
    const [{ UIGallery }, messages] = await Promise.all([
      import("./gallery"),
      getMessages(),
    ]);
    return (
      <MergedIntlProvider messages={pickAdminClientMessages(messages ?? {})}>
        <UIGallery />
      </MergedIntlProvider>
    );
  }
  notFound();
}

/** Synthetic examples belong to development; this gate executes synchronously on
 * the server and forms a compile-time DCE boundary so production builds drop
 * the dev-only client gallery bundle. */
export default function UIGalleryPage() {
  if (process.env.NODE_ENV !== "production") {
    return <UIGalleryWithAdminMessages />;
  }
  notFound();
}
