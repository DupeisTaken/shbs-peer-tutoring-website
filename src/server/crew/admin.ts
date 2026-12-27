import { TRPCError } from "@trpc/server";
import { lockAccountProfilesWithActors } from "~/server/account-profile-lock";
import { activeManagementActor } from "~/server/admin/management-helpers";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { staleConflict } from "~/server/concurrency";
import { resolveMergedSurvivorId } from "~/server/crew/flags";
import { getActiveSemesterPatrolScope } from "~/server/period";
import { assertFeatureEnabled } from "~/server/program/features";
import { lockProgramRooms } from "~/server/room-order";
import { requireSchoolParticipation } from "~/server/school-departure";
import { assertCanMutateTargetUser } from "~/server/target-protection";
import { inTransaction, type DomainDb } from "~/server/transactions";

/** Set a crew member's lifecycle status: ACTIVE (enable/re-enable), INACTIVE (soft-remove,
 *  revertible), or OPTED_OUT. Use a crew registration code to add a brand-new crew member. */
export function setCrewStatus(
  db: DomainDb,
  actorSession: { id: string; name?: string | null },
  input: {
    userId: string;
    status: "ACTIVE" | "INACTIVE" | "OPTED_OUT";
    expectedProfileVersion?: number;
    expectedStatus?: "ACTIVE" | "INACTIVE" | "OPTED_OUT" | null;
  },
) {
  return inTransaction(db, async (tx) => {
    await lockAccountProfilesWithActors(tx, [input.userId], [actorSession.id]);
    const actor = await activeManagementActor(tx, actorSession.id, false, {
      prelocked: true,
    });
    const target = await tx.user.findUnique({
      where: { id: input.userId },
      select: {
        id: true,
        role: true,
        crewStatus: true,
        profileVersion: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        suspendedAt: true,
      },
    });
    if (!target) {
      if (
        input.expectedProfileVersion !== undefined ||
        input.expectedStatus !== undefined
      ) {
        staleConflict();
      }
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    assertCanMutateTargetUser({
      actorRole: actor.role,
      targetRole: target.role,
      action: "modify crew status for",
    });
    if (target.mergedIntoId || target.recoveryVoidedAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Retired or voided accounts cannot be modified.",
      });
    }
    if (target.suspendedAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Suspended accounts cannot change crew status.",
      });
    }
    if (target.role === "VIEWER") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Viewer cannot be a Crew member.",
      });
    }
    if (
      (input.expectedProfileVersion !== undefined &&
        target.profileVersion !== input.expectedProfileVersion) ||
      (input.expectedStatus !== undefined &&
        target.crewStatus !== input.expectedStatus)
    ) {
      staleConflict();
    }
    if (input.status === "ACTIVE") {
      await assertFeatureEnabled(tx, "CREW");
      await requireSchoolParticipation(tx, input.userId);
    }
    await tx.user.update({
      where: { id: input.userId },
      data: { crewStatus: input.status },
    });
    await recordAudit(
      {
        userId: actorSession.id,
        userName: actor.name ?? actor.username ?? actorSession.name,
        role: actor.role,
        operation: "admin.setCrewStatus",
        action: `Set crew status to ${input.status}`,
        entity: "User",
        entityId: input.userId,
      },
      tx,
    );
    return { ok: true };
  });
}

/** Crew members (anyone with a crewStatus) + their patrol tally. Crew hours are separate from
 *  tutoring. Crew-only logins (role CREW) can be hard-deleted; tutor-crew are managed via status. */
export async function listCrewRoster(
  db: DomainDb,
  opts: { maskManagementData: boolean },
) {
  const isViewer = opts.maskManagementData;
  const scope = await getActiveSemesterPatrolScope(db);
  const [users, agg, retired] = await Promise.all([
    db.user.findMany({
      where: {
        crewStatus: { not: null },
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
      orderBy: { name: "asc" },
      // Fall back to username (never email) for the label — emails are PII masked from VIEWER, and
      // the unmasked `name` key must never carry one.
      select: {
        id: true,
        name: true,
        username: true,
        role: true,
        crewStatus: true,
        profileVersion: true,
        tutor: { select: { englishName: true } },
      },
    }),
    scope
      ? db.patrol.groupBy({
          by: ["crewUserId"],
          where: { termId: { in: scope.termIds } },
          _sum: { hours: true },
          _count: { _all: true },
        })
      : Promise.resolve(
          [] as {
            crewUserId: string;
            _sum: { hours: number | null };
            _count: { _all: number };
          }[],
        ),
    db.user.findMany({
      where: { mergedIntoId: { not: null } },
      select: { id: true, mergedIntoId: true },
    }),
  ]);
  // Attribute current totals through the explicit merge map; patrol evidence keeps
  // its original author, while each live crew member appears only once.
  const survivorById = new Map(
    retired.map((user) => [user.id, user.mergedIntoId!]),
  );
  const byUser = new Map<string, { hours: number; count: number }>();
  for (const patrol of agg) {
    const id = resolveMergedSurvivorId(patrol.crewUserId, survivorById);
    if (!id) continue;
    const previous = byUser.get(id) ?? { hours: 0, count: 0 };
    byUser.set(id, {
      hours: previous.hours + (patrol._sum.hours ?? 0),
      count: previous.count + patrol._count._all,
    });
  }
  const rank = { ACTIVE: 0, OPTED_OUT: 1, INACTIVE: 2 } as Record<
    string,
    number
  >;
  return (
    users
      .map((u) => ({
        id: u.id,
        name: u.name ?? u.username ?? "—",
        // Keep the legacy name/sort projection; expose its current source for display-only fallbacks.
        canonicalName: u.name,
        username: u.username,
        tutor: u.tutor?.englishName ?? null,
        crewOnly: u.role === "CREW",
        status: u.crewStatus ?? "INACTIVE",
        patrols: byUser.get(u.id)?.count ?? 0,
        hours: byUser.get(u.id)?.hours ?? 0,
        // Keep concurrency metadata off read-only observer responses (paired with management-read-models).
        ...(isViewer ? {} : { profileVersion: u.profileVersion }),
      }))
      // Active first, then by patrol count.
      .sort(
        (a, b) =>
          (rank[a.status] ?? 9) - (rank[b.status] ?? 9) ||
          b.patrols - a.patrols ||
          a.name.localeCompare(b.name),
      )
  );
}

/** Save the crew's room patrol order (roomIds in the order they should be visited). */
export function setPatrolOrder(
  db: DomainDb,
  actorId: string,
  input: { roomIds: string[]; expectedRoomIds?: string[] },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, actorId);
    await lockProgramRooms(tx);
    if (input.expectedRoomIds !== undefined) {
      const rooms = await tx.room.findMany({
        orderBy: [{ patrolOrder: "asc" }, { name: "asc" }],
        select: { id: true },
      });
      const currentIds = rooms.map((room) => room.id);
      if (
        JSON.stringify(currentIds) !== JSON.stringify(input.expectedRoomIds)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "The room patrol order changed. Reload the current rooms before saving.",
        });
      }
      const uniqueIds = new Set(input.roomIds);
      if (
        uniqueIds.size !== input.roomIds.length ||
        uniqueIds.size !== rooms.length ||
        rooms.some((room) => !uniqueIds.has(room.id))
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Room catalog changed. Reload the current rooms before saving patrol order.",
        });
      }
    } else {
      const uniqueIds = [...new Set(input.roomIds)];
      const existing = await tx.room.findMany({
        where: { id: { in: uniqueIds } },
        select: { id: true },
      });
      if (existing.length !== uniqueIds.length) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "One or more rooms were not found.",
        });
      }
    }
    for (let i = 0; i < input.roomIds.length; i++) {
      await tx.room.update({
        where: { id: input.roomIds[i]! },
        data: { patrolOrder: i },
      });
    }
    return { ok: true };
  });
}

type CrewSummaryCountsRow = {
  openFlags: number;
  members: number;
  openApplications: number;
  openRequests: number;
};

async function loadCrewSummaryCountsFallback(
  db: DomainDb,
): Promise<CrewSummaryCountsRow> {
  const [openFlags, members, openApplications, openRequests] =
    await Promise.all([
      db.sessionFlag.count({ where: { state: "PENDING" } }),
      db.user.count({
        where: {
          crewStatus: "ACTIVE",
          mergedIntoId: null,
          recoveryVoidedAt: null,
        },
      }),
      db.crewApplication.count({ where: { status: "PENDING" } }),
      db.crewStatusRequest.count({ where: { state: "PENDING" } }),
    ]);
  return { openFlags, members, openApplications, openRequests };
}

/** Headline current-semester crew totals for the dashboard + activity: patrols, crew hours,
 *  open discrepancy flags, active members, and pending application / opt-out request counts. */
export async function getCrewSummary(db: DomainDb) {
  // Run the 4 independent counts in 1 SQL round-trip concurrently with active
  // semester scope + patrol aggregation (falling back cleanly when $queryRaw is
  // absent or mocked to return []).
  const patrolPromise = getActiveSemesterPatrolScope(db).then((scope) =>
    scope
      ? db.patrol.aggregate({
          where: { termId: { in: scope.termIds } },
          _sum: { hours: true },
          _count: { _all: true },
        })
      : { _sum: { hours: 0 }, _count: { _all: 0 } },
  );
  const countsPromise: Promise<CrewSummaryCountsRow> =
    typeof (db as Partial<DomainDb>).$queryRaw === "function"
      ? db
          .$queryRaw<CrewSummaryCountsRow[]>`
            SELECT
              (SELECT COUNT(*)::int FROM "SessionFlag" WHERE state = 'PENDING'::"SessionFlagState") AS "openFlags",
              (SELECT COUNT(*)::int FROM "User" WHERE "crewStatus" = 'ACTIVE'::"CrewStatus" AND "mergedIntoId" IS NULL AND "recoveryVoidedAt" IS NULL) AS members,
              (SELECT COUNT(*)::int FROM "CrewApplication" WHERE status = 'PENDING'::"CrewApplicationStatus") AS "openApplications",
              (SELECT COUNT(*)::int FROM "CrewStatusRequest" WHERE state = 'PENDING'::"CrewRequestState") AS "openRequests"
          `
          .then((rows) => {
            const row = rows[0];
            if (
              !row ||
              typeof row !== "object" ||
              !("openFlags" in row) ||
              !("members" in row) ||
              !("openApplications" in row) ||
              !("openRequests" in row)
            ) {
              return loadCrewSummaryCountsFallback(db);
            }
            return {
              openFlags: Number(row.openFlags),
              members: Number(row.members),
              openApplications: Number(row.openApplications),
              openRequests: Number(row.openRequests),
            };
          })
      : loadCrewSummaryCountsFallback(db);

  const [patrolAgg, counts] = await Promise.all([patrolPromise, countsPromise]);
  return {
    patrols: patrolAgg._count._all,
    hours: patrolAgg._sum.hours ?? 0,
    openFlags: counts.openFlags,
    members: counts.members,
    openApplications: counts.openApplications,
    openRequests: counts.openRequests,
  };
}

/** Pending crew applications (public "apply to be crew" submissions), earliest-first. */
export async function listCrewApplications(
  db: DomainDb,
  opts: { maskManagementData: boolean },
) {
  const isViewer = opts.maskManagementData;
  const apps = await db.crewApplication.findMany({
    where: { status: "PENDING" },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      name: true,
      email: true,
      gradeLevel: true,
      preferredContact: true,
      message: true,
      createdAt: true,
    },
  });
  // Withhold the applicant's free-text message from VIEWER.
  return isViewer ? apps.map((a) => ({ ...a, message: null })) : apps;
}

/** Accepted crew applications with an outstanding (unused, unexpired) code — so the issued code
 *  stays visible on /admin/crew where it was issued. The code is withheld from the VIEWER.
 *  Revoking the code on /admin/registration-codes reverts the application to PENDING. */
export async function listCrewIssuedCodes(
  db: DomainDb,
  opts: { maskManagementData: boolean },
) {
  const canSee = !opts.maskManagementData;
  const codes = await db.registrationCode.findMany({
    where: {
      crewApplicationId: { not: null },
      usedAt: null,
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      code: true,
      label: true,
      expiresAt: true,
      crewApplicationId: true,
    },
  });
  const appIds = codes
    .map((c) => c.crewApplicationId)
    .filter((x): x is string => !!x);
  const apps = appIds.length
    ? await db.crewApplication.findMany({
        where: { id: { in: appIds } },
        select: { id: true, name: true },
      })
    : [];
  const nameById = new Map(apps.map((a) => [a.id, a.name]));
  return codes.map((c) => ({
    id: c.id,
    code: canSee ? c.code : null,
    name:
      (c.crewApplicationId ? nameById.get(c.crewApplicationId) : null) ??
      (canSee ? c.label : null) ??
      "—",
    expiresAt: c.expiresAt,
  }));
}

/** Pending crew opt-out/reentry requests (member-initiated), earliest-first. Opt-out becomes
 *  approvable only after its recall cooldown elapses. */
export async function listCrewRequests(
  db: DomainDb,
  opts: { maskManagementData: boolean },
) {
  const isViewer = opts.maskManagementData;
  const now = new Date();
  const reqs = await db.crewStatusRequest.findMany({
    where: { state: "PENDING" },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      kind: true,
      eligibleAt: true,
      reason: true,
      createdAt: true,
      user: { select: { id: true, name: true, username: true } },
    },
  });
  return reqs.map((r) => ({
    id: r.id,
    kind: r.kind,
    member: r.user.name ?? r.user.username ?? "—",
    canonicalName: r.user.name,
    username: r.user.username,
    // Withhold the member-entered request reason from VIEWER.
    reason: isViewer ? null : r.reason,
    eligibleAt: r.eligibleAt,
    approvable: r.kind === "REENTRY" || !r.eligibleAt || r.eligibleAt <= now,
    createdAt: r.createdAt,
  }));
}
