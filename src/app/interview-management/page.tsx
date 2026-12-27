import { redirect } from "next/navigation";
import { requirePageActor } from "~/server/auth/page-guards";

/** Existing notification links remain valid after moving the staff workspace;
 * live actor access blocks non-staff, observers, suspended, and unverified
 * accounts in one hop so nobody lands on a hidden `#interview-records` anchor. */
export default async function Page() {
  await requirePageActor({
    requireManagementWrite: true,
    forbiddenRedirect: "/",
  });
  redirect("/admin/applications#interview-records");
}
