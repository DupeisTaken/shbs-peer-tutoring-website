import { Prisma } from "../../../generated/prisma";
import { SCHEDULING_MAINTENANCE_VERSION } from "./maintenance";

/**
 * Shared SQL predicate matching a non-SCHEDULED cohort that is NOT protected by
 * an allowed suppression or pairing-backed extra-source anchor. Used by both the
 * background worker probe (`session-planning-delivery.ts`) and sweep candidate
 * queries (`window-and-sweep.ts`) so sweep eligibility cannot drift.
 */
export const sqlNonScheduledSuppressionClause: Prisma.Sql = Prisma.sql`
  c.status <> 'SCHEDULED'
  AND NOT (
    r.kind <> 'CANCEL'
    AND (
      EXISTS (
        SELECT 1 FROM "SessionPlanParticipant" sp
        WHERE sp."cohortId" = c.id
          AND sp."tutoringPauseSuppressed"
      )
      OR (
        r.kind = 'EXTRA'
        AND p."generationKey" LIKE 'extra-source:%'
        AND NOT c."sourceInvalidated"
      )
      OR (
        NOT c.rescheduled
        AND p.kind = 'REGULAR'
        AND (
          c."sourceInvalidated"
          OR EXISTS (
            SELECT 1 FROM "SessionPlanParticipant" sp
            WHERE sp."cohortId" = c.id
              AND sp."calendarSuppressed"
          )
        )
      )
    )
  )
`;

/**
 * Shared SQL predicate matching a `PENDING` or `SPLIT_REQUESTED` planning
 * request that is immediately due for sweep settlement. Assumes aliases:
 * `r` (`SessionPlanningRequest`), `o` (`SessionPlanningOffer`),
 * `c` (`SessionPlanCohort`), and `p` (`SessionPlan`).
 */
export function sqlDueRequestPredicate(now: Date): Prisma.Sql {
  return Prisma.sql`
    (r.status = 'PENDING' AND (
      o."cutoffAt" <= ${now}
      OR o."startsAt" <= ${now}
      OR c."startsAt" <= ${now}
      OR (${sqlNonScheduledSuppressionClause})
      OR EXISTS (
        SELECT 1 FROM "SessionPlanningResponse" s
        WHERE s."offerId" = o.id
          AND s.state = 'PENDING'
          AND s."deliveredAt" IS NOT NULL
          AND s.deadline <= ${now}
      )
    ))
    OR (r.status = 'SPLIT_REQUESTED' AND (
      c."startsAt" <= ${now}
      OR (${sqlNonScheduledSuppressionClause})
    ))
  `;
}

/**
 * Shared `EXISTS (...)` check for whether any planning request currently needs
 * sweep settlement as of `now`.
 */
export function sqlPendingSweepExists(now: Date): Prisma.Sql {
  return Prisma.sql`
    EXISTS (
      SELECT 1
      FROM "SessionPlanningRequest" r
      LEFT JOIN "SessionPlanningOffer" o ON o.id = r."currentOfferId"
      LEFT JOIN "SessionPlanCohort" c ON c.id = r."cohortId"
      LEFT JOIN "SessionPlan" p ON p.id = c."planId"
      WHERE r.status IN ('PENDING', 'SPLIT_REQUESTED')
        AND (${sqlDueRequestPredicate(now)})
    )
  `;
}

/**
 * Shared SQL check verifying that scheduling maintenance triggers, versioned
 * settlement state, and dirty-event settlement queue are clean.
 */
export function sqlSchedulingMetadataClean(): Prisma.Sql {
  return Prisma.sql`
    public.scheduling_verify_maintenance_triggers()
    AND EXISTS (
      SELECT 1 FROM public."SchedulingMaintenanceState" s
      WHERE s.id = 'program'
        AND s."settlementVersion" = ${SCHEDULING_MAINTENANCE_VERSION}
        AND NOT s."settlementBatchActive"
    )
    AND NOT EXISTS (
      SELECT 1 FROM public."SchedulingDirtyEvent" e
      WHERE e."settlementPending"
    )
  `;
}
