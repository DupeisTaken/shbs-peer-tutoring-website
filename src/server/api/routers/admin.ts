import { createTRPCRouter } from "~/server/api/trpc";
import { adminAccountsGovernanceProcedures } from "./admin/accounts-governance";
import { adminApplicationsProcedures } from "./admin/applications";
import { adminCatalogueProcedures } from "./admin/catalogue";
import { adminContentAuditProcedures } from "./admin/content-audit";
import { adminCrewFlagsProcedures } from "./admin/crew-flags";
import { adminMeetingsAdjustmentsProcedures } from "./admin/meetings-adjustments";
import { adminPeriodsReportsProcedures } from "./admin/periods-reports";
import { adminRostersProcedures } from "./admin/rosters";
import { adminSchedulingProcedures } from "./admin/scheduling";

export { resetFullPeriodReportGuardForTest } from "~/server/admin/period-report";

/**
 * Admin tRPC router composed from 9 plain inferred procedure-record modules into a
 * single `createTRPCRouter(...)` call so every 2-segment wire path (`admin.<proc>`),
 * full end-to-end type inference, and proposal input schema parsing remain intact.
 */
export const adminRouter = createTRPCRouter({
  ...adminRostersProcedures,
  ...adminAccountsGovernanceProcedures,
  ...adminSchedulingProcedures,
  ...adminPeriodsReportsProcedures,
  ...adminCrewFlagsProcedures,
  ...adminApplicationsProcedures,
  ...adminContentAuditProcedures,
  ...adminCatalogueProcedures,
  ...adminMeetingsAdjustmentsProcedures,
});
