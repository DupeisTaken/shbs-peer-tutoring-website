import { TRPCError } from "@trpc/server";
import { notificationInAppEvent } from "~/lib/notification-details";
import { lockAccountProfilesWithActors } from "~/server/account-profile-lock";
import {
  activeManagementActor,
  type TUTOR_APP_STATUS,
} from "~/server/admin/management-helpers";
import { recordDomainAudit } from "~/server/audit/evidence";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { staleConflict } from "~/server/concurrency";
import { assertMutableProgramRecords } from "~/server/imported-records";
import {
  assertRecordedInterviewService,
  clearInterviewHours,
  interviewServiceContext,
} from "~/server/interview-hours";
import { validatePanel } from "~/server/interviews";
import { notifyTutors } from "~/server/notifications/create";
import { findDatabaseErrorCode } from "~/server/pg-errors";
import { assertFeatureEnabled, getFeatures } from "~/server/program/features";
import { getNameFieldPolicy } from "~/server/program/name-fields";
import { lockCatalogue } from "~/server/qualifications";
import {
  beginAdmissionRecoveryCapture,
  finishAdmissionRecoveryCapture,
} from "~/server/recovery/capture";
import {
  assertRequestProcessable,
  lockApplicationReview,
  requestInvalidity,
} from "~/server/request-invalidity";
import { lockSessionPlanning } from "~/server/session-planning";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";
import { applicationIdentitySummaries } from "~/server/tutors/application-identity";
import {
  reconcileApplicationPrelocked,
  resolveApplicationReconcileProfileLockIds,
} from "~/server/tutors/application-status";

async function orNullOnNotFound<T>(query: Promise<T>): Promise<T | null> {
  try {
    return await query;
  } catch (error) {
    if (findDatabaseErrorCode(error, ["P2025"]) !== null) {
      return null;
    }
    throw error;
  }
}

export async function listAdminTutorApplications(
  db: DomainDb,
  maskManagementData: boolean,
) {
  // Sparse unit-test doubles often stub only `tutorApplication.findMany` with nested
  // relations; keep the single-query include fallback when flat table delegates are absent.
  const canBatchFlat = Boolean(
    db.applicationSubjectIntent &&
      db.interviewAssignment &&
      db.interviewVote &&
      db.tutor &&
      db.subject &&
      db.subjectLevel,
  );

  let apps: Array<
    Awaited<ReturnType<typeof db.tutorApplication.findMany>>[number] & {
      subjectIntents: Array<
        Awaited<
          ReturnType<typeof db.applicationSubjectIntent.findMany>
        >[number] & {
          subject: { name: string; level: { name: string } | null };
        }
      >;
      interviewers: Array<
        Awaited<ReturnType<typeof db.interviewAssignment.findMany>>[number] & {
          tutor: { id: string; englishName: string };
        }
      >;
      votes: Array<{
        accept: boolean;
        comment: string | null;
        tutor: { englishName: string };
      }>;
      decidedByTutor: { englishName: string } | null;
    }
  >;
  let protectedCodes: Array<{
    applicationId: string | null;
    kind: string;
    tutorId: string | null;
    usedAt: Date | null;
  }>;
  let preloadedIdentityOptions:
    | Parameters<typeof applicationIdentitySummaries>[2]
    | undefined;

  if (canBatchFlat) {
    // Load flat, parameterless tables in one parallel wave and join via Map in O(N),
    // avoiding Prisma's multi-hundred-param IN lists and 4x redundant Tutor fetches.
    const [
      rawApps,
      allIntents,
      allInterviewers,
      allVotes,
      allTutors,
      allSubjects,
      allSubjectLevels,
      loadedCodes,
      nameFieldPolicy,
    ] = await Promise.all([
      db.tutorApplication.findMany({
        orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      }),
      db.applicationSubjectIntent.findMany(),
      db.interviewAssignment.findMany(),
      db.interviewVote.findMany({
        select: {
          applicationId: true,
          tutorId: true,
          accept: true,
          comment: !maskManagementData,
        },
      }),
      db.tutor.findMany({
        select: {
          id: true,
          englishName: true,
          email: !maskManagementData,
          firstName: !maskManagementData,
          lastName: !maskManagementData,
          preferredName: !maskManagementData,
          alternativeNames: !maskManagementData,
          updatedAt: !maskManagementData,
        },
      }),
      db.subject.findMany({
        select: { id: true, name: true, levelId: true },
      }),
      db.subjectLevel.findMany({
        select: { id: true, name: true },
      }),
      !maskManagementData
        ? db.registrationCode.findMany({
            where: {
              applicationId: { not: null },
              OR: [{ tutorId: { not: null } }, { usedAt: { not: null } }],
            },
            select: {
              applicationId: true,
              kind: true,
              tutorId: true,
              usedAt: true,
            },
          })
        : Promise.resolve([]),
      !maskManagementData ? getNameFieldPolicy(db) : Promise.resolve(undefined),
    ]);

    const levelsById = new Map(
      allSubjectLevels.map((l) => [l.id, { name: l.name }]),
    );
    const subjectsById = new Map(
      allSubjects.map((s) => [
        s.id,
        {
          name: s.name,
          level: s.levelId ? (levelsById.get(s.levelId) ?? null) : null,
        },
      ]),
    );
    const tutorsById = new Map(allTutors.map((t) => [t.id, t]));

    const intentsByApp = new Map<
      string,
      Array<
        (typeof allIntents)[number] & {
          subject: { name: string; level: { name: string } | null };
        }
      >
    >();
    for (const intent of allIntents) {
      const subject = subjectsById.get(intent.subjectId);
      if (!subject) continue;
      const row = { ...intent, subject };
      const list = intentsByApp.get(intent.applicationId);
      if (list) list.push(row);
      else intentsByApp.set(intent.applicationId, [row]);
    }

    const interviewersByApp = new Map<
      string,
      Array<
        (typeof allInterviewers)[number] & {
          tutor: { id: string; englishName: string };
        }
      >
    >();
    for (const assignment of allInterviewers) {
      const tutor = tutorsById.get(assignment.tutorId);
      if (!tutor) continue;
      const row = {
        ...assignment,
        tutor: { id: tutor.id, englishName: tutor.englishName },
      };
      const list = interviewersByApp.get(assignment.applicationId);
      if (list) list.push(row);
      else interviewersByApp.set(assignment.applicationId, [row]);
    }

    const votesByApp = new Map<
      string,
      Array<{
        accept: boolean;
        comment: string | null;
        tutor: { englishName: string };
      }>
    >();
    for (const vote of allVotes) {
      const tutor = tutorsById.get(vote.tutorId);
      if (!tutor) continue;
      const row = {
        accept: vote.accept,
        comment: vote.comment,
        tutor: { englishName: tutor.englishName },
      };
      const list = votesByApp.get(vote.applicationId);
      if (list) list.push(row);
      else votesByApp.set(vote.applicationId, [row]);
    }

    apps = rawApps.map((app) => {
      const decider = app.decidedByTutorId
        ? tutorsById.get(app.decidedByTutorId)
        : undefined;
      return {
        ...app,
        subjectIntents: intentsByApp.get(app.id) ?? [],
        interviewers: interviewersByApp.get(app.id) ?? [],
        votes: votesByApp.get(app.id) ?? [],
        decidedByTutor: decider ? { englishName: decider.englishName } : null,
      };
    });
    protectedCodes = loadedCodes;
    preloadedIdentityOptions = { tutorsById, nameFieldPolicy };
  } else {
    apps = await db.tutorApplication.findMany({
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      include: {
        subjectIntents: {
          include: {
            subject: {
              select: { name: true, level: { select: { name: true } } },
            },
          },
        },
        interviewers: {
          include: { tutor: { select: { id: true, englishName: true } } },
        },
        votes: {
          select: {
            accept: true,
            comment: true,
            tutor: { select: { englishName: true } },
          },
        },
        decidedByTutor: { select: { englishName: true } },
      },
    });
    const appIds = apps.map((app) => app.id);
    protectedCodes =
      !maskManagementData && appIds.length
        ? await db.registrationCode.findMany({
            where: {
              applicationId: { in: appIds },
              OR: [{ tutorId: { not: null } }, { usedAt: { not: null } }],
            },
            select: {
              applicationId: true,
              kind: true,
              tutorId: true,
              usedAt: true,
            },
          })
        : [];
  }

  if (!maskManagementData) {
    const openInitialApps = apps.filter(
      (app) =>
        app.type === "INITIAL" &&
        ["PENDING", "INTERVIEW"].includes(app.status),
    );
    const identitySummaries = openInitialApps.length
      ? await applicationIdentitySummaries(
          db,
          openInitialApps,
          preloadedIdentityOptions,
        )
      : new Map<string, { needsReview: boolean }>();

    const legacyTutors = new Map<string, Set<string>>();
    const nonDeletableCodeApps = new Set<string>();
    for (const code of protectedCodes) {
      if (!code.applicationId) continue;
      if (code.tutorId != null || code.usedAt != null) {
        nonDeletableCodeApps.add(code.applicationId);
      }
      if (code.kind === "TUTOR" && code.tutorId) {
        const targets =
          legacyTutors.get(code.applicationId) ?? new Set<string>();
        targets.add(code.tutorId);
        legacyTutors.set(code.applicationId, targets);
      }
    }
    return apps.map((app) => {
      const targets =
        app.type === "INITIAL" &&
        app.status === "ACCEPTED" &&
        !app.promotedTutorId
          ? legacyTutors.get(app.id)
          : undefined;
      // Reissued codes may share one tutor; conflicting bindings must not guess.
      const legacyTutorId =
        targets?.size === 1 ? ([...targets][0] ?? null) : null;
      const invalidity = requestInvalidity(app);
      const canDelete =
        !invalidity.isInvalid &&
        app.type === "INITIAL" &&
        app.status !== "RECALLED" &&
        app.status !== "INTERVIEW" &&
        app.promotedTutorId == null &&
        app.interviewCompletedAt == null &&
        app.decidedByTutorId == null &&
        !nonDeletableCodeApps.has(app.id);
      return {
        ...app,
        ...invalidity,
        canDelete,
        setupTutorId: app.promotedTutorId ?? legacyTutorId,
        identityNeedsReview:
          identitySummaries.get(app.id)?.needsReview ?? false,
      };
    });
  }
  // Withhold panelist deliberation free-text (vote comments) from VIEWER.
  return apps.map((a) => ({
    ...a,
    ...requestInvalidity(a, false),
    canDelete: false,
    setupTutorId: null,
    identityNeedsReview: false,
    votes: a.votes.map((v) => ({ ...v, comment: null })),
  }));
}

export async function assignApplicationInterviewers(
  db: DomainDb,
  actorSession: {
    userId: string;
    role: string;
    tutorId: string | null | undefined;
  },
  input: {
    applicationId: string;
    tutorIds: string[];
    headTutorId: string;
    expectedUpdatedAt: Date;
    repairReason?: string;
  },
) {
  await assertFeatureEnabled(db, "INTERVIEWS");
  const tutorIds = [...new Set(input.tutorIds)];
  if (!tutorIds.includes(input.headTutorId)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "The head must be one of the assigned interviewers.",
    });
  }
  const app = await db.tutorApplication.findUnique({
    where: { id: input.applicationId },
    select: { name: true, status: true },
  });
  if (!app)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Application not found.",
    });
  if (app.status === "ACCEPTED" && !["HEAD", "ADMIN"].includes(actorSession.role))
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Only Admin or Head can replace the panel of an accepted applicant and revoke its tutor grant.",
    });
  const found = await db.tutor.count({
    where: { id: { in: tutorIds }, status: "ACTIVE" },
  });
  if (found !== tutorIds.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Unknown tutor selected.",
    });
  }

  await inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const prelockedProfileIds = await resolveApplicationReconcileProfileLockIds(
      tx,
      input.applicationId,
    );
    await lockAccountProfilesWithActors(tx, prelockedProfileIds, [
      actorSession.userId,
    ]);
    const actor = await activeManagementActor(tx, actorSession.userId, false, {
      prelocked: true,
    });
    await lockCatalogue(tx);
    await lockSessionPlanning(tx);
    await lockApplicationReview(tx, input.applicationId);
    const lockedApplication = await orNullOnNotFound(
      tx.tutorApplication.findUniqueOrThrow({
        where: { id: input.applicationId },
        include: { interviewers: true, votes: true },
      }),
    );
    if (!lockedApplication) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Application not found.",
      });
    }
    assertRequestProcessable(lockedApplication);
    const qualificationPanel = lockedApplication.type !== "INITIAL";
    const repairingPanel =
      qualificationPanel && lockedApplication.status === "INTERVIEW";
    if (qualificationPanel) {
      if (
        actorSession.tutorId === lockedApplication.requestedTutorId ||
        actor.tutorId === lockedApplication.requestedTutorId
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Another Admin or Head must choose your review panel.",
        });
      if (
        !["PENDING", "INTERVIEW"].includes(lockedApplication.status) ||
        lockedApplication.decidedAt ||
        lockedApplication.decidedByTutorId ||
        lockedApplication.qualificationDecidedById ||
        lockedApplication.qualificationSnapshot !== null ||
        lockedApplication.decisionComment !== null
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "Keep the existing qualification review and panel history.",
        });
      if (repairingPanel && !input.repairReason)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Explain why this open qualification panel needs repair.",
        });
      if (
        !lockedApplication.requestedTutorId ||
        !lockedApplication.requestedSubjectId
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "This qualification request has no recorded applicant or subject.",
        });
      if (
        lockedApplication.requestedTutorId &&
        tutorIds.includes(lockedApplication.requestedTutorId)
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "An applicant cannot review their own qualification request.",
        });
      const chair = await tx.user.findUnique({
        where: { tutorId: input.headTutorId },
        select: { role: true, tutorAccessRevoked: true },
      });
      if (
        !chair ||
        chair.tutorAccessRevoked ||
        !["ADMIN", "HEAD"].includes(chair.role)
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Choose an Admin or Head tutor as chair for additional qualifications.",
        });
    }
    if (
      lockedApplication.status === "ACCEPTED" &&
      !["HEAD", "ADMIN"].includes(actor.role)
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Applicant membership changed. Admin or Head must review replacement of this panel.",
      });
    await validatePanel(tx, input.applicationId, tutorIds, input.headTutorId);
    const oldPanel = lockedApplication.interviewers;
    const previousService = repairingPanel
      ? await interviewServiceContext(
          tx,
          input.applicationId,
          lockedApplication,
        )
      : null;
    const retainedCredits = previousService?.credits ?? [];
    if (repairingPanel && lockedApplication.interviewCompletedAt)
      await assertRecordedInterviewService(
        tx,
        input.applicationId,
        lockedApplication,
        {
          completedAt: lockedApplication.interviewCompletedAt,
          durationMin: lockedApplication.interviewDurationMin ?? 0,
          attendedTutorIds: oldPanel
            .filter((row) => row.attended)
            .map((row) => row.tutorId),
        },
      );
    else if (repairingPanel && retainedCredits.length)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Interview credits have no recorded completion. Review the service evidence before repairing this panel.",
      });
    const retainedAttendees = new Set(
      retainedCredits.map((row) => row.tutorId),
    );
    // Concurrency guard on the application — rolls back the panel edit on a stale write.
    const upd = await tx.tutorApplication.updateMany({
      where: {
        id: input.applicationId,
        updatedAt: input.expectedUpdatedAt,
      },
      data: {
        status: "INTERVIEW",
        // Panel repair changes the voting body, never who earned service.
        // Completed service and exact source credits remain historical evidence.
        ...(!repairingPanel && {
          interviewCompletedAt: null,
          interviewDurationMin: null,
          decidedAt: null,
          decidedByTutorId: null,
          decisionComment: null,
        }),
      },
    });
    if (upd.count === 0) staleConflict();
    await reconcileApplicationPrelocked(
      tx,
      input.applicationId,
      prelockedProfileIds,
    );
    if (!repairingPanel)
      await clearInterviewHours(
        tx,
        input.applicationId,
        oldPanel.map((row) => row.tutorId),
      );
    // Replacing a panel starts a fresh review; votes from its previous panel cannot decide it.
    await tx.interviewVote.deleteMany({
      where: { applicationId: input.applicationId },
    });
    await tx.interviewAssignment.deleteMany({
      where: { applicationId: input.applicationId },
    });
    await tx.interviewAssignment.createMany({
      data: tutorIds.map((tutorId) => ({
        applicationId: input.applicationId,
        tutorId,
        isHead: tutorId === input.headTutorId,
        attended:
          repairingPanel && !!lockedApplication.interviewCompletedAt
            ? retainedAttendees.has(tutorId)
            : false,
      })),
    });
    if (repairingPanel)
      // Explicit feature evidence retains superseded deliberations/attendance;
      // the generic scalar audit intentionally omits these private fields.
      await recordDomainAudit(tx, {
        operation: "admin.assignInterviewers",
        entity: "TutorApplication",
        entityId: input.applicationId,
        action: "Repaired open qualification interview panel",
        reason: input.repairReason,
        before: lockedApplication,
        after: { status: "INTERVIEW" },
        effects: {
          panelRepairVersion: 1,
          expectedUpdatedAt: input.expectedUpdatedAt.toISOString(),
          previousPanel: oldPanel.map((row) => ({
            tutorId: row.tutorId,
            isHead: row.isHead,
            attended: row.attended,
            assignedAt: row.createdAt.toISOString(),
          })),
          replacementPanel: tutorIds.map((tutorId) => ({
            tutorId,
            isHead: tutorId === input.headTutorId,
            attended:
              !!lockedApplication.interviewCompletedAt &&
              retainedAttendees.has(tutorId),
          })),
          supersededVotes: lockedApplication.votes.map((vote) => ({
            tutorId: vote.tutorId,
            accept: vote.accept,
            comment: vote.comment,
            createdAt: vote.createdAt.toISOString(),
          })),
          retainedService: {
            sourceRevision: previousService?.sourceRevision ?? 0,
            eligibleTutorIds:
              previousService?.eligibleTutorIds ??
              oldPanel.map((row) => row.tutorId),
            completedAt:
              lockedApplication.interviewCompletedAt?.toISOString() ?? null,
            durationMin: lockedApplication.interviewDurationMin,
            schoolYear: lockedApplication.interviewSchoolYear,
            quarter: lockedApplication.interviewQuarter,
            scheduledAt:
              lockedApplication.interviewAt?.toISOString() ?? null,
            credits: retainedCredits.map((row) => ({
              id: row.id,
              tutorId: row.tutorId,
              type: row.type,
              amount: row.amount,
              month: row.month,
              schoolYear: row.schoolYear,
              quarter: row.quarter,
              reason: row.reason,
            })),
          },
        },
      });
    // Notify the assigned panelists atomically inside the transaction.
    await notifyTutors(
      tutorIds,
      {
        ...notificationInAppEvent("interview_panel_assigned", undefined, {
          en: `You were assigned to the interview panel for ${lockedApplication.name}.`,
          zh: `你已被分配至 ${lockedApplication.name} 的面试小组。`,
        }),
        title: "You're on an interview panel",
        body: `Applicant: ${lockedApplication.name}`,
        link: "/schedule#tutor-interviews",
      },
      tx,
    );
  });
  return { ok: true };
}

export async function setAdminApplicationStatus(
  db: DomainDb,
  actorUser: { id: string; name?: string | null },
  input: {
    id: string;
    status: (typeof TUTOR_APP_STATUS)[number];
    expectedUpdatedAt: Date;
    reason?: string;
  },
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const prelockedProfileIds = await resolveApplicationReconcileProfileLockIds(
      tx,
      input.id,
    );
    await lockAccountProfilesWithActors(tx, prelockedProfileIds, [actorUser.id]);
    await activeManagementActor(tx, actorUser.id, false, {
      prelocked: true,
    });
    await lockCatalogue(tx);
    await lockSessionPlanning(tx);
    await lockApplicationReview(tx, input.id);
    const prev = await tx.tutorApplication.findUnique({
      where: { id: input.id },
      select: {
        type: true,
        status: true,
        invalidatedAt: true,
        decidedAt: true,
        interviewers: { select: { tutorId: true } },
      },
    });
    if (!prev)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Application not found.",
      });
    if (prev.type !== "INITIAL")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Qualification applications must be reviewed through the qualification workflow.",
      });

    assertRequestProcessable(prev);
    // Recalled qualification requests cannot enter the legacy status/undo workflow.
    if (prev.status === "RECALLED")
      throw new TRPCError({
        code: "CONFLICT",
        message: "This qualification request was recalled.",
      });
    const interviewsEnabled = (await getFeatures(tx)).INTERVIEWS;
    const hasInterviewHistory =
      prev.status === "INTERVIEW" ||
      prev.decidedAt != null ||
      prev.interviewers.length > 0;
    /**
     * Once a panel owns an application, only the assigned chair may record its outcome through
     * tutor.decideInterview. Blocking every alternate status transition also preserves the
     * chair identity, votes and decision note after completion. Before panel assignment,
     * management may still reject an applicant during ordinary screening. When the interview
     * module is disabled, direct acceptance remains available for panel-free applications.
     */
    if (
      input.status !== prev.status &&
      (hasInterviewHistory ||
        input.status === "INTERVIEW" ||
        (interviewsEnabled && input.status === "ACCEPTED"))
    )
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Interview panels and outcomes must use the assigned interview workflow.",
      });
    const recoveryActionId =
      input.status === "ACCEPTED" && prev.status !== "ACCEPTED"
        ? await beginAdmissionRecoveryCapture(tx, input.id)
        : null;
    const updated = await tx.tutorApplication.updateMany({
      where: { id: input.id, updatedAt: input.expectedUpdatedAt },
      data: { status: input.status },
    });
    if (updated.count === 0) staleConflict();
    // On the transition to ACCEPTED, add the applicant to the tutors list.
    await reconcileApplicationPrelocked(tx, input.id, prelockedProfileIds, {
      id: actorUser.id,
      name: actorUser.name ?? null,
    });
    await finishAdmissionRecoveryCapture(tx, recoveryActionId);
    const after = await tx.tutorApplication.findUniqueOrThrow({
      where: { id: input.id },
      select: { updatedAt: true },
    });
    if (prev.status !== input.status) {
      await recordAudit(
        {
          userId: actorUser.id,
          userName: actorUser.name,
          action: `Set application status to ${input.status.toLowerCase()}`,
          entity: "TutorApplication",
          entityId: input.id,
          reason: input.reason,
          undo: {
            kind: "application.status",
            payload: {
              id: input.id,
              status: prev.status,
              expectedUpdatedAt: after.updatedAt.toISOString(),
            },
          },
        },
        tx,
      );
    }
    return { ok: true };
  });
}

export async function deleteAdminApplication(
  db: DomainDb,
  actorSession: {
    userId: string;
    userName?: string | null;
    role: string;
  },
  input: { id: string; reason?: string },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, actorSession.userId);
    await lockApplicationReview(tx, input.id);
    await assertMutableProgramRecords(tx, [
      { entity: "TutorApplication", recordId: input.id },
    ]);
    const row = await orNullOnNotFound(
      tx.tutorApplication.findUniqueOrThrow({
        where: { id: input.id },
      }),
    );
    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Application not found.",
      });
    }
    assertRequestProcessable(row);
    // Protect in-flight/completed interviews, recalled records, qualification requests,
    // promoted tutor provenance, and redeemed registration codes. Only unpromoted
    // initial applications without a completed interview or redeemed code may be deleted.
    if (row.status === "RECALLED" || row.status === "INTERVIEW")
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          row.status === "RECALLED"
            ? "Recalled applications must be retained for history."
            : "Applications with an active interview cannot be deleted.",
      });
    if (row.type !== "INITIAL")
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Qualification applications must be retained for history.",
      });
    if (
      row.promotedTutorId != null ||
      (await tx.registrationCode.count({
        where: { applicationId: input.id, tutorId: { not: null } },
      })) > 0
    )
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Applications that promoted a tutor must be retained for history.",
      });
    if (row.interviewCompletedAt != null || row.decidedByTutorId != null)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Applications with a completed interview must be retained for history.",
      });
    const usedCodes = await tx.registrationCode.count({
      where: { applicationId: input.id, usedAt: { not: null } },
    });
    if (usedCodes > 0)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Applications with redeemed registration codes cannot be deleted.",
      });
    await tx.registrationCode.updateMany({
      where: { applicationId: input.id, usedAt: null },
      data: {
        expiresAt: new Date(0),
        emailVerifiedAt: null,
        emailCodeHash: null,
        emailCodeExpiresAt: null,
      },
    });
    const deleted = await tx.tutorApplication.delete({
      where: { id: input.id },
    });
    await recordAudit(
      {
        userId: actorSession.userId,
        userName: actorSession.userName,
        role: actorSession.role,
        operation: "admin.deleteApplication",
        action: `Deleted tutor application for ${deleted.name}`,
        entity: "TutorApplication",
        entityId: deleted.id,
        before: row,
        after: null,
        reason: input.reason,
      },
      tx,
    );
    return deleted;
  });
}
