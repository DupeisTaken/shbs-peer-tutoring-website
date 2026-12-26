import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { normalizeEmailLocale } from "~/lib/email-locale";
import {
  isInterviewChairRole,
  isInterviewRejectionProposalChairRole,
} from "~/lib/interview-chair";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  notificationInstant,
  notificationList,
} from "~/lib/notification-facts";
import { INTERVIEW_CHAIR_POLICY_REQUIRED_ERROR } from "~/lib/policy-evidence";
import { lockAccountProfilesWithActors } from "~/server/account-profile-lock";
import { MAX_CODE_ATTEMPTS } from "~/server/auth/registration";
import { lockUsernameNamespace } from "~/server/auth/username";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import {
  afterCommitDatabase,
  approvalScope,
  databaseScope,
  deferUntilCommit,
} from "~/server/db-scope";
import { interviewScheduledEmailCopy } from "~/server/email/direct-email-copy";
import { emailSender, isEmailDeliveryAvailable } from "~/server/email/sender";
import {
  INTERVIEW_HOURS_REASON,
  interviewHourRows,
  interviewHoursId,
  interviewServiceInput,
  recordInterviewApprovalService,
  sameInterviewCompletionEvidence,
} from "~/server/interview-hours";
import { validateInterviewDecision } from "~/server/interviews";
import { notifyAdmins, notifyTutors } from "~/server/notifications/create";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { assertFeatureEnabled } from "~/server/program/features";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { approveQualification, lockCatalogue } from "~/server/qualifications";
import {
  beginAdmissionRecoveryCapture,
  finishAdmissionRecoveryCapture,
} from "~/server/recovery/capture";
import { withRecoveryDeliverySource } from "~/server/recovery/delivery-effects";
import {
  assertRequestProcessable,
  lockApplicationReview,
} from "~/server/request-invalidity";
import { lockSessionPlanning } from "~/server/session-planning";
import {
  inTransaction,
  lockEntity,
  safeErrorMeta,
  type DomainDb,
} from "~/server/transactions";
import {
  reconcileApplicationPrelocked,
  resolveApplicationReconcileProfileLockIds,
} from "./application-status";
import { assertLiveActiveTutor } from "./profile";

export const setInterviewTimeInput = z.object({
  applicationId: z.string().min(1),
  interviewAt: z.coerce.date().nullable(),
  expectedUpdatedAt: z.coerce.date().optional(),
});

export const castInterviewVoteInput = z.object({
  applicationId: z.string().min(1),
  accept: z.boolean(),
  comment: z.string().trim().max(500).optional(),
});

export const decideInterviewInput = z.object({
  applicationId: z.string().min(1),
  accept: z.boolean(),
  comment: z.string().trim().min(1, "Add a brief comment").max(500),
  expectedUpdatedAt,
  completion: interviewServiceInput.optional(),
  approvedSubjectIds: z.array(z.string().min(1)).max(10).optional(),
});

/**
 * Project one `tutor.myInterviews` row with least-privilege privacy masking:
 * - Active participating tutors (`tutor.status === "ACTIVE" && portalAccess.canParticipate`)
 *   keep active interview details on valid records; applicant contact email is still masked
 *   on invalidated or closed (`ACCEPTED`/`REJECTED`/`RECALLED`) historical records, and
 *   invalidated records mask private applicant academic/qualification/commentary fields.
 * - Inactive (`OPTED_OUT`, `GRADUATED`, `TRANSFERRED`, `ARCHIVED`, `PENDING`) or departed
 *   callers receive `canChair: false` and masked applicant `email`, `subjectIntents[].grade`,
 *   `qualificationReason`, other panelists' `votes[].comment`, and `decisionComment`, while
 *   retaining read-only historical summaries and their own authored vote.
 */
export function projectTutorInterviewPrivacy<
  TSubjectIntent extends { grade: string | null },
  TVote extends { tutorId: string; comment: string | null },
>(params: {
  activeTutor: boolean;
  myTutorId: string;
  role: string;
  isHead: boolean;
  isInvalid: boolean;
  status: string;
  email: string;
  qualificationReason: string | null;
  decisionComment: string | null;
  subjectIntents: readonly TSubjectIntent[];
  votes: readonly TVote[];
}) {
  const isOpen = params.status === "PENDING" || params.status === "INTERVIEW";
  const canViewContact = params.activeTutor && !params.isInvalid && isOpen;
  const canViewDetails = params.activeTutor && !params.isInvalid;
  return {
    canChair:
      params.activeTutor && params.isHead && isInterviewChairRole(params.role),
    email: canViewContact ? params.email : null,
    qualificationReason: canViewDetails ? params.qualificationReason : null,
    decisionComment: canViewDetails ? params.decisionComment : null,
    subjectIntents: canViewDetails
      ? [...params.subjectIntents]
      : params.subjectIntents.map((intent) => ({ ...intent, grade: null })),
    votes: canViewDetails
      ? [...params.votes]
      : params.votes.map((vote) => ({
          ...vote,
          comment: vote.tutorId === params.myTutorId ? vote.comment : null,
        })),
  };
}

/** Applications the signed-in tutor is assigned to interview, with candidate details,
 *  the panel's votes, and the head's final decision. */
export async function myInterviews(
  db: DomainDb,
  session: { tutorId: string; role: string },
  canParticipate: boolean,
) {
  await assertFeatureEnabled(db, "INTERVIEWS");
  const myTutorId = session.tutorId;
  const [callerTutor, assignments] = await Promise.all([
    db.tutor.findUnique({
      where: { id: myTutorId },
      select: { status: true },
    }),
    db.interviewAssignment.findMany({
      where: { tutorId: myTutorId },
      orderBy: { application: { createdAt: "desc" } },
      select: {
        isHead: true,
        application: {
          select: {
            id: true,
            name: true,
            type: true,
            qualificationReason: true,
            invalidatedAt: true,
            email: true,
            status: true,
            updatedAt: true,
            interviewAt: true,
            interviewCompletedAt: true,
            interviewDurationMin: true,
            decisionComment: true,
            decidedAt: true,
            decidedByTutor: { select: { englishName: true } },
            subjectIntents: {
              select: {
                subjectId: true,
                taken: true,
                grade: true,
                subject: {
                  select: {
                    id: true,
                    name: true,
                    active: true,
                    level: { select: { name: true, active: true } },
                  },
                },
              },
            },
            interviewers: {
              select: {
                tutorId: true,
                attended: true,
                isHead: true,
                tutor: { select: { englishName: true } },
              },
            },
            votes: {
              select: {
                tutorId: true,
                accept: true,
                comment: true,
                tutor: { select: { englishName: true } },
              },
            },
          },
        },
      },
    }),
  ]);
  const activeTutor = callerTutor?.status === "ACTIVE" && canParticipate;
  const [credits, pendingDecisions] = assignments.length
    ? await Promise.all([
        db.serviceHourAdjustment.findMany({
          where: {
            tutorId: myTutorId,
            id: {
              in: assignments.map((a) =>
                interviewHoursId(a.application.id, myTutorId),
              ),
            },
            type: "EXTRA",
            reason: INTERVIEW_HOURS_REASON,
          },
          select: { id: true, amount: true },
        }),
        db.approvalRequest.findMany({
          where: {
            state: "PENDING",
            operation: "tutor.decideInterview",
            OR: assignments.map((a) => ({
              payload: {
                path: ["json", "applicationId"],
                equals: a.application.id,
              },
            })),
          },
          select: { payload: true },
        }),
      ])
    : [[], []];
  return assignments.map((a) => {
    const { invalidatedAt, ...application } = a.application;
    const isInvalid = !!invalidatedAt;
    const privacy = projectTutorInterviewPrivacy({
      activeTutor,
      myTutorId,
      role: session.role,
      isHead: a.isHead,
      isInvalid,
      status: application.status,
      email: application.email,
      qualificationReason: application.qualificationReason,
      decisionComment: application.decisionComment,
      subjectIntents: application.subjectIntents,
      votes: application.votes,
    });
    const myVote = privacy.votes.find((v) => v.tutorId === myTutorId) ?? null;
    const accepts = privacy.votes.filter((v) => v.accept).length;
    const rejects = privacy.votes.length - accepts;
    return {
      isHead: a.isHead,
      ...application,
      // Keep historical chair assignment distinct from current active authority
      // and mask private applicant PII / third-party panel notes for inactive,
      // departed, invalidated, or closed records.
      ...privacy,
      panel: application.interviewers.map((person) => ({
        tutorId: person.tutorId,
        name: person.tutor.englishName,
        isHead: person.isHead,
        attended: person.attended,
      })),
      isInvalid,
      myAwardedHours:
        credits.find(
          (row) => row.id === interviewHoursId(application.id, myTutorId),
        )?.amount ?? 0,
      pendingDecision:
        ["PENDING", "INTERVIEW"].includes(application.status) &&
        pendingDecisions.some(
          ({ payload }) =>
            payload &&
            typeof payload === "object" &&
            !Array.isArray(payload) &&
            payload.json &&
            typeof payload.json === "object" &&
            !Array.isArray(payload.json) &&
            payload.json.applicationId === application.id,
        ),
      myVote: myVote
        ? { accept: myVote.accept, comment: myVote.comment }
        : null,
      tally: { accepts, rejects },
    };
  });
}

/**
 * Set the interview time for an application. Only its assigned Admin/Head chair
 * may do this; other panelists' current eligibility does not block scheduling.
 */
export async function setInterviewTime(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof setInterviewTimeInput>,
) {
  let candidateEmail:
    | {
        to: string;
        startsAt: Date;
        timeZone: string;
        rescheduled: boolean;
        locale: ReturnType<typeof normalizeEmailLocale>;
      }
    | undefined;
  const updated = await inTransaction(db, async (tx) => {
    // Canonical order: username-namespace -> email-notifications-setting -> User FOR SHARE
    // -> policy:tutor-policy -> application-review. Holding username-namespace serializes
    // Notification inserts with account deletion; email-notifications-setting serializes
    // ProgramSettings.emailNotificationsEnabled reads with program.setEmailNotifications;
    // panel replacement uses the same namespace/application locks, so recheck current chair
    // authority and policy consent only after acquiring them.
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "email-notifications-setting");
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    await lockPolicy(tx, "tutor-policy");
    await lockApplicationReview(tx, input.applicationId);
    await assertFeatureEnabled(tx, "INTERVIEWS");
    const assignment = await tx.interviewAssignment.findUnique({
      where: {
        applicationId_tutorId: {
          applicationId: input.applicationId,
          tutorId,
        },
      },
      select: { isHead: true },
    });
    const currentChair = await tx.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        tutorId: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        tutorAccessRevoked: true,
        schoolDeparture: { select: { reason: true } },
        tutor: { select: { status: true } },
      },
    });
    if (
      !assignment?.isHead ||
      currentChair?.tutorId !== tutorId ||
      !isInterviewChairRole(currentChair.role) ||
      currentChair.suspendedAt ||
      currentChair.mergedIntoId ||
      currentChair.recoveryVoidedAt ||
      currentChair.tutorAccessRevoked ||
      currentChair.schoolDeparture?.reason ||
      currentChair.tutor?.status !== "ACTIVE"
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "Only the assigned Admin or Head chair can set the interview time.",
      });
    }
    await requirePolicy(tx, userId, "tutor-policy");
    const application = await tx.tutorApplication.findUniqueOrThrow({
      where: { id: input.applicationId },
    });
    assertRequestProcessable(application);
    if (application.status === "RECALLED")
      throw new TRPCError({
        code: "CONFLICT",
        message: "This qualification request was recalled.",
      });
    if (application.status === "ACCEPTED" || application.status === "REJECTED")
      throw new TRPCError({
        code: "CONFLICT",
        message: "This interview is closed.",
      });
    if (
      input.expectedUpdatedAt &&
      application.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "This interview changed since you loaded it. Reload and try again.",
      });
    const timeChanged =
      (application.interviewAt?.getTime() ?? null) !==
      (input.interviewAt?.getTime() ?? null);
    // Saving the same instant (or leaving it unset) after access/version checks
    // is a no-op: do not churn updatedAt or re-notify panelists/applicants.
    if (!timeChanged) {
      return application;
    }
    const saved = await tx.tutorApplication.update({
      where: { id: input.applicationId },
      data: { interviewAt: input.interviewAt },
    });
    // Tell the rest of the panel (and the candidate) when a time is set or changed.
    if (input.interviewAt) {
      const panel = await tx.interviewAssignment.findMany({
        where: {
          applicationId: input.applicationId,
          tutorId: { not: tutorId },
        },
        select: { tutorId: true },
      });
      const tz = await getProgramTimeZone(tx);
      await notifyTutors(
        panel.map((p) => p.tutorId),
        {
          ...notificationInAppEvent(
            "interview_scheduled",
            {
              startsAt: input.interviewAt.toISOString(),
              timeZone: tz,
            },
            {
              en: `Interview scheduled for ${saved.name} on ${notificationInstant(input.interviewAt, tz, "en")}.`,
              zh: `已为 ${saved.name} 安排面试，时间：${notificationInstant(input.interviewAt, tz, "zh")}。`,
            },
          ),
          title: "Interview scheduled",
          body: `An interview was scheduled for ${new Intl.DateTimeFormat("en", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }).format(input.interviewAt)}.`,
          link: "/schedule#tutor-interviews",
        },
        tx,
      );
      if (
        application.type !== "INITIAL" &&
        application.requestedTutorId &&
        application.requestedTutorId !== tutorId &&
        !panel.some((p) => p.tutorId === application.requestedTutorId)
      ) {
        // Existing tutor requesting an additional subject or higher level.
        await notifyTutors(
          [application.requestedTutorId],
          {
            ...notificationInAppEvent(
              "interview_scheduled",
              {
                startsAt: input.interviewAt.toISOString(),
                timeZone: tz,
              },
              {
                en: `Your qualification interview is scheduled for ${notificationInstant(input.interviewAt, tz, "en")}.`,
                zh: `你的科目资格面试已安排在 ${notificationInstant(input.interviewAt, tz, "zh")}。`,
              },
            ),
            title: "Interview scheduled",
            body: `Your qualification interview is scheduled for ${new Intl.DateTimeFormat("en", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }).format(input.interviewAt)}.`,
            link: "/dashboard#qualification-requests",
          },
          tx,
        );
      } else if (application.type === "INITIAL") {
        const email = application.email.trim().toLowerCase();
        const programSettings = await tx.programSettings.findUnique({
          where: { id: "program" },
          select: { emailNotificationsEnabled: true },
        });
        if (
          programSettings?.emailNotificationsEnabled &&
          z.string().email().safeParse(email).success &&
          isEmailDeliveryAvailable("PROGRAM")
        ) {
          candidateEmail = {
            to: email,
            startsAt: input.interviewAt,
            timeZone: tz,
            rescheduled: application.interviewAt !== null,
            locale: normalizeEmailLocale(application.emailLocale),
          };
        }
      }
    }
    return saved;
  });
  // Schedule best-effort applicant interview notice via afterCommitScope so SMTP
  // runs strictly after commit inside this try/catch rather than being bypassed
  // by emailSender.send's internal deferUntilCommit or triggering onFailure.
  if (candidateEmail) {
    const deliveryDb = afterCommitDatabase(db);
    const mail = {
      category: "PROGRAM" as const,
      to: candidateEmail.to,
      ...interviewScheduledEmailCopy({
        startsAt: candidateEmail.startsAt,
        timeZone: candidateEmail.timeZone,
        rescheduled: candidateEmail.rescheduled,
        locale: candidateEmail.locale,
      }),
    };
    const deliverCandidateEmail = async () => {
      try {
        const liveSettings = await deliveryDb.programSettings.findUnique({
          where: { id: "program" },
          select: { emailNotificationsEnabled: true },
        });
        if (
          !liveSettings?.emailNotificationsEnabled ||
          !isEmailDeliveryAvailable("PROGRAM")
        ) {
          return;
        }
        await emailSender.send(mail);
      } catch (error) {
        /* Best-effort candidate email; schedule update already committed. */
        console.error(
          "[tutor.setInterviewTime] applicant interview email failed",
          safeErrorMeta(error),
        );
      }
    };
    if (!deferUntilCommit(deliverCandidateEmail) && !databaseScope.getStore()) {
      await deliverCandidateEmail();
    }
  }
  return updated;
}

/**
 * Cast (or update) the caller's interview vote for an application. Any assigned panelist
 * may vote; row-scoped to applications the caller is actually on the panel for.
 */
export function castInterviewVote(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof castInterviewVoteInput>,
) {
  return inTransaction(db, async (tx) => {
    // Canonical order: username-namespace -> User FOR SHARE -> policy:tutor-policy
    // -> application-review. Holding username-namespace serializes AuditLog writes
    // with account deletion.
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    await lockPolicy(tx, "tutor-policy");
    await lockApplicationReview(tx, input.applicationId);
    await assertLiveActiveTutor(tx, userId, tutorId);
    await assertFeatureEnabled(tx, "INTERVIEWS");
    const assignment = await tx.interviewAssignment.findUnique({
      where: {
        applicationId_tutorId: {
          applicationId: input.applicationId,
          tutorId,
        },
      },
      select: { tutorId: true },
    });
    if (!assignment) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "You are not on this interview panel.",
      });
    }
    await requirePolicy(tx, userId, "tutor-policy");
    const app = await tx.tutorApplication.findUniqueOrThrow({
      where: { id: input.applicationId },
    });
    assertRequestProcessable(app);
    if (app.status !== "INTERVIEW")
      throw new TRPCError({
        code: "CONFLICT",
        message: "This interview is closed.",
      });
    const comment = input.comment?.trim() ? input.comment.trim() : null;
    const existingVote = await tx.interviewVote.findUnique({
      where: {
        applicationId_tutorId: {
          applicationId: input.applicationId,
          tutorId,
        },
      },
      select: { tutorId: true },
    });
    const vote = await tx.interviewVote.upsert({
      where: {
        applicationId_tutorId: {
          applicationId: input.applicationId,
          tutorId,
        },
      },
      update: { accept: input.accept, comment },
      create: {
        applicationId: input.applicationId,
        tutorId,
        accept: input.accept,
        comment,
      },
    });
    // Notify the chair once when the final missing panelist submits their vote.
    if (!existingVote) {
      const panel = await tx.interviewAssignment.findMany({
        where: { applicationId: input.applicationId },
        select: { tutorId: true, isHead: true },
      });
      const chair = panel.find((person) => person.isHead);
      if (chair && chair.tutorId !== tutorId) {
        const votedCount = await tx.interviewVote.count({
          where: {
            applicationId: input.applicationId,
            tutorId: { in: panel.map((person) => person.tutorId) },
          },
        });
        if (panel.length > 0 && votedCount === panel.length) {
          const link =
            app.type === "INITIAL"
              ? "/dashboard#chair-interviews"
              : `/admin/applications#application-${app.id}`;
          await notifyTutors(
            [chair.tutorId],
            {
              ...notificationInAppEvent("interview_votes_ready", undefined, {
                en: `All panel votes are in for ${app.name}. Open the interview to record the final decision.`,
                zh: `${app.name} 的面试小组已全部完成投票，可前往记录最终决定。`,
              }),
              title: "Interview ready for decision",
              body: `All panel votes are in for ${app.name}.`,
              link,
              inAppOnly: true,
            },
            tx,
          );
        }
      }
    }
    return vote;
  });
}

/**
 * The assigned Admin/Head chair approves admission and service atomically.
 * Rejections and previously queued decisions retain their reviewed workflow.
 */
export function decideInterview(
  db: DomainDb,
  session: { user: { id: string }; role: string; tutorId?: string | null },
  input: z.infer<typeof decideInterviewInput>,
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    // The reviewer authorizes the change; the assigned chair remains the decision's author.
    const reviewId = approvalScope.getStore();
    let chairUserId = session.user.id;
    if (reviewId) {
      const proposal = await tx.approvalRequest.findUniqueOrThrow({
        where: { id: reviewId },
      });
      if (
        proposal.operation !== "tutor.decideInterview" ||
        !["ADMIN", "HEAD"].includes(session.role)
      )
        throw new TRPCError({ code: "FORBIDDEN" });
      chairUserId = proposal.requesterId;
    }
    // Canonical order: program:period -> username-namespace -> sorted account-profile:*
    // (covering both admission promotion candidates and promoted/grant tutor owners on
    // accept and reject, matching reconcileApplicationPrelocked & approval.ts replay) ->
    // sorted User locks -> policy:tutor-policy -> course-catalogue ->
    // planned-room-schedule -> session-planning -> application-review.
    const prelockedProfileIds = await resolveApplicationReconcileProfileLockIds(
      tx,
      input.applicationId,
    );
    await lockAccountProfilesWithActors(
      tx,
      prelockedProfileIds,
      reviewId ? [session.user.id, chairUserId] : [session.user.id],
    );
    await lockPolicy(tx, "tutor-policy");
    await lockCatalogue(tx);
    await lockSessionPlanning(tx);
    await lockApplicationReview(tx, input.applicationId);
    await assertFeatureEnabled(tx, "INTERVIEWS");
    if (reviewId) {
      const currentReviewer = await tx.user.findUnique({
        where: { id: session.user.id },
        select: {
          role: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
      if (
        !currentReviewer ||
        !["ADMIN", "HEAD"].includes(currentReviewer.role) ||
        currentReviewer.suspendedAt ||
        currentReviewer.mergedIntoId ||
        currentReviewer.recoveryVoidedAt
      )
        throw new TRPCError({ code: "FORBIDDEN" });
    }
    const currentChair = await tx.user.findUnique({
      where: { id: chairUserId },
      select: {
        name: true,
        username: true,
        role: true,
        tutorId: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        tutorAccessRevoked: true,
        schoolDeparture: { select: { reason: true } },
      },
    });
    const chairTutorId = reviewId
      ? (currentChair?.tutorId ?? null)
      : session.tutorId;
    const queuedRejectionProposal = Boolean(reviewId && !input.accept);
    const chairRoleEligible = queuedRejectionProposal
      ? isInterviewRejectionProposalChairRole(currentChair?.role)
      : isInterviewChairRole(currentChair?.role);
    if (
      !chairTutorId ||
      currentChair?.tutorId !== chairTutorId ||
      !chairRoleEligible ||
      currentChair.suspendedAt ||
      currentChair.mergedIntoId ||
      currentChair.recoveryVoidedAt ||
      currentChair.tutorAccessRevoked ||
      currentChair.schoolDeparture?.reason ||
      !(await tx.tutor.count({
        where: { id: chairTutorId, status: "ACTIVE" },
      }))
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "An active assigned interview chair is required.",
      });
    await requirePolicy(tx, chairUserId, "tutor-policy", {
      message:
        chairUserId === session.user.id
          ? undefined
          : INTERVIEW_CHAIR_POLICY_REQUIRED_ERROR,
    });
    await validateInterviewDecision(
      tx,
      input.applicationId,
      input.accept,
      chairTutorId,
      queuedRejectionProposal ? { chairEligibility: "recorded" } : undefined,
    );
    const assignment = await tx.interviewAssignment.findUnique({
      where: {
        applicationId_tutorId: {
          applicationId: input.applicationId,
          tutorId: chairTutorId,
        },
      },
      select: { isHead: true },
    });
    if (!assignment?.isHead) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only the head interviewer can record the decision.",
      });
    }

    const before = await tx.tutorApplication.findUniqueOrThrow({
      where: { id: input.applicationId },
      include: {
        interviewers: true,
        subjectIntents: { select: { subjectId: true } },
      },
    });
    if (before.type !== "INITIAL" || before.status === "RECALLED")
      throw new TRPCError({
        code: "CONFLICT",
        message: "This application cannot receive this interview decision.",
      });
    const requestedQualifications = input.accept
      ? [...new Set(input.approvedSubjectIds ?? [])]
      : [];
    if (requestedQualifications.length > 0) {
      const appliedSubjectIds = new Set(
        before.subjectIntents.map((intent) => intent.subjectId),
      );
      if (
        requestedQualifications.some(
          (subjectId) => !appliedSubjectIds.has(subjectId),
        )
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Only subjects requested on this application can be confirmed during interview approval.",
        });
    }
    if (input.accept) {
      // Only a previously queued, Head-reviewed payload may omit completion.
      // A new direct approval can never recreate the former decision-only path.
      if (!input.completion && !reviewId)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Report interview duration, completion time and attendance before approving.",
        });
      if (
        before.status === "ACCEPTED" &&
        input.completion &&
        before.decidedByTutorId === chairTutorId &&
        before.decisionComment === input.comment
      ) {
        const credits = await interviewHourRows(
          tx,
          before.id,
          before.interviewers.map((p) => p.tutorId),
        );
        const confirmedLogs = before.promotedTutorId
          ? await tx.auditLog.findMany({
              where: {
                operation: "tutor.decideInterview",
                entity: "TutorQualification",
                entityId: before.promotedTutorId,
              },
              select: { details: true },
            })
          : [];
        const confirmedSet = new Set<string>();
        for (const entry of confirmedLogs) {
          const details = entry.details as {
            applicationId?: unknown;
            subjectId?: unknown;
          } | null;
          if (
            details?.applicationId === before.id &&
            typeof details.subjectId === "string"
          )
            confirmedSet.add(details.subjectId);
        }
        const qualificationsMatch =
          confirmedSet.size === requestedQualifications.length &&
          requestedQualifications.every((subjectId) =>
            confirmedSet.has(subjectId),
          );
        if (
          qualificationsMatch &&
          sameInterviewCompletionEvidence(before, credits, input.completion)
        )
          return { ok: true };
      }
    }
    // A fresh version cannot reopen a final outcome. Keep the exact accepted
    // receipt above read-only, then apply this boundary to both decisions.
    if (before.status !== "INTERVIEW")
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "This interview has already been decided. Reload its current outcome.",
      });
    if (before.updatedAt.getTime() !== input.expectedUpdatedAt.getTime())
      staleConflict();
    if (input.accept && input.completion) {
      if (!z.string().email().safeParse(before.email.trim()).success)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Add a valid applicant email before approving so tutor registration can be prepared.",
        });
      await recordInterviewApprovalService(
        tx,
        before.id,
        before,
        input.completion,
      );
    }

    const recoveryActionId = input.accept
      ? await beginAdmissionRecoveryCapture(tx, input.applicationId)
      : null;
    // The source lock and pre-write version check cover both completion and decision.
    await tx.tutorApplication.update({
      where: { id: input.applicationId },
      data: {
        status: input.accept ? "ACCEPTED" : "REJECTED",
        decisionComment: input.comment,
        decidedAt: new Date(),
        decidedByTutorId: chairTutorId,
      },
    });

    // On the transition to ACCEPTED, issue a registration code so the applicant can
    // self-register a verified account (see promoteApplicantToTutor).
    const chairActorName = currentChair.name ?? currentChair.username ?? null;
    await reconcileApplicationPrelocked(
      tx,
      input.applicationId,
      prelockedProfileIds,
      {
        id: chairUserId,
        name: chairActorName,
      },
    );
    let confirmedQualificationTutorId: string | null = null;
    if (input.accept && requestedQualifications.length > 0) {
      const promotedForQual = await tx.tutorApplication.findUniqueOrThrow({
        where: { id: before.id },
        select: { promotedTutorId: true },
      });
      if (promotedForQual.promotedTutorId) {
        confirmedQualificationTutorId = promotedForQual.promotedTutorId;
        for (const subjectId of requestedQualifications) {
          await approveQualification(
            tx,
            promotedForQual.promotedTutorId,
            subjectId,
            chairUserId,
          );
        }
      }
    }
    await finishAdmissionRecoveryCapture(tx, recoveryActionId);
    if (confirmedQualificationTutorId) {
      for (const subjectId of requestedQualifications) {
        await tx.auditLog.create({
          data: {
            userId: chairUserId,
            userName: chairActorName,
            operation: "tutor.decideInterview",
            entity: "TutorQualification",
            entityId: confirmedQualificationTutorId,
            action: `Confirmed subject qualification during interview approval: ${subjectId}`,
            details: {
              applicationId: before.id,
              subjectId,
              qualified: true,
            },
          },
        });
      }
    }
    if (input.accept && input.completion) {
      // Reconciliation owns provisioning. Verify its exact outcome rather than
      // claiming success if a malformed legacy code prevented valid issuance.
      const promoted = await tx.tutorApplication.findUniqueOrThrow({
        where: { id: before.id },
        select: { promotedTutorId: true },
      });
      const email = before.email.trim().toLowerCase();
      const tutorId = promoted.promotedTutorId;
      const linked =
        tutorId &&
        (await tx.user.count({
          where: {
            tutorId,
            email,
            emailVerifiedAt: { not: null },
            tutorAccessRevoked: false,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
          },
        }));
      const codes = tutorId
        ? await tx.registrationCode.findMany({
            where: {
              applicationId: before.id,
              tutorId,
              email,
              kind: "TUTOR",
              code: { not: null },
              attempts: { lt: MAX_CODE_ATTEMPTS },
              usedAt: null,
              expiresAt: { gt: new Date() },
            },
            select: { code: true },
          })
        : [];
      // Legacy rows may contain blank plaintext, which cannot be shared for setup.
      const usableCode = codes.some(({ code }) => !!code?.trim());
      if (!linked && !usableCode)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Tutor registration could not be prepared. Review the application's existing account or invitation before approving.",
        });
      const grants = tutorId
        ? await tx.qualificationGrant.findMany({
            where: { tutorId },
            select: { subjectId: true },
          })
        : [];
      const grantedSubjects = grants.length
        ? await tx.subject.findMany({
            where: { id: { in: grants.map((grant) => grant.subjectId) } },
            select: { name: true, level: { select: { name: true } } },
            orderBy: { name: "asc" },
          })
        : [];
      const awarded = notificationList(
        grantedSubjects.map(
          (subject) =>
            `${subject.name}${subject.level ? ` (${subject.level.name})` : ""}`,
        ),
      );
      await withRecoveryDeliverySource(
        tx,
        {
          entity: "TutorApplication",
          recordId: input.applicationId,
          ...(recoveryActionId ? { actionId: recoveryActionId } : {}),
        },
        () =>
          notifyAdmins(
            {
              title: "Interview approved",
              ...notificationInAppEvent("interview_approved", undefined, {
                en: `${before.name}'s interview was approved and they were admitted as a tutor.${awarded ? ` Subjects: ${awarded}.` : ""}`,
                zh: `${before.name} 通过了面试，已录取为辅导伙伴。${awarded ? `获批科目：${awarded}。` : ""}`,
              }),
              link: `/admin/applications#application-${input.applicationId}`,
              inAppOnly: true,
            },
            undefined,
            tx,
          ),
      );
    }
    return { ok: true };
  });
}
