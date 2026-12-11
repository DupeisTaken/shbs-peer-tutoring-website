import { redirect } from "next/navigation";
import { pageMetadata } from "~/server/branding-metadata";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";

export async function generateMetadata() {
  return pageMetadata("admin.nav.links.crewReview");
}

export default async function RouteLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const features = await getFeatures(db);
  if (!features.CREW) redirect("/admin");
  return children;
}
