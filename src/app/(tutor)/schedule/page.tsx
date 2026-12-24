import { pageMetadata } from "~/server/branding-metadata";

// Preserve existing schedule and notification URLs while sharing one workspace.
export async function generateMetadata() {
  return pageMetadata("tutor.workspace.schedule");
}

export { default } from "../dashboard/page";
