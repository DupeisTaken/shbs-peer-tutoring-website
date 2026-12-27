import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { accountMembership } from "~/lib/account-membership";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { staleConflict } from "~/server/concurrency";
import { approvalScope } from "~/server/db-scope";
import {
  interviewCompletionInput,
  reviewInterviewCompletion,
} from "~/server/interview-hours";
import { lockEntity, type TransactionDb } from "~/server/transactions";
import {
  applicationIdentityCorrectionInput,
  validateApplicationIdentityCorrection,
} from "~/server/tutors/application-identity";
import type { Prisma } from "../../../../generated/prisma";
import { authoritySnapshot } from "../authority";
import { toTimestampMs, type TargetCaptureContext } from "./shared";

/** Acquire canonical two-phase tutee review and entity locks across
 * `[tuteeId, executionId, ...activeCoTuteeIds]` (Phase 1 ascending `(email, id, tuteeId)`
 * `student-survey:*` + `StudentSurvey FOR UPDATE`; Phase 2 ascending `tuteeId` uniform
 * `tutee:*` + `Tutee FOR UPDATE`), matching `lockParticipantDomain`, `correctCardReview`,
 * and `student.decideAppeal` so neither queue capture nor approval replay inverts the DAG. */
async function lockTuteeScopeInCanonicalOrder(
  client: TransactionDb,
  tuteeId: string,
) {
  const { lockTuteeReviewsInOrder, resolveActivePairingCoTuteeIds } =
    await import("~/server/request-review");
  const scopeIds = new Set<string>([tuteeId]);
  if (typeof client.participantConsolidation?.findUnique === "function") {
    const { executionParticipantId } =
      await import("~/server/participant-execution");
    scopeIds.add(await executionParticipantId(client, "TUTEE", tuteeId));
  }
  for (const coId of await resolveActivePairingCoTuteeIds(client, [
    ...scopeIds,
  ])) {
    scopeIds.add(coId);
  }
  await lockTuteeReviewsInOrder(client, [...scopeIds]);
}

const ACCOUNT_PROFILE_TARGET_OPERATIONS = new Set([
  "admin.updateAccountProfile",
  "admin.updateAccountUsername",
  "admin.updateAccountAcademics",
  "admin.setUserCanTutor",
  "admin.setUserCanTranslate",
  "admin.setMemberships",
  "admin.setCrewStatus",
  "admin.suspendUser",
  "admin.reinstateUser",
  "departure.setState",
]);

export async function captureEarlyParticipantsWorkflowTargets(
  ctx: TargetCaptureContext,
): Promise<Record<string, Prisma.InputJsonValue> | null> {
  const { client, operation, input, evidence, capturedTargets } = ctx;
  const includeAuthorityContext = evidence.includeAuthorityContext ?? false;

  if (operation === "admin.correctApplicationIdentity") {
    // Queue interception happens before the resolver. Capture only a validated,
    // locked correction; replay repeats the same validation before fingerprinting.
    if (!evidence.actorId) throw new TRPCError({ code: "FORBIDDEN" });
    let identity;
    if (evidence.prelockedScope) {
      identity = await validateApplicationIdentityCorrection(
        client,
        applicationIdentityCorrectionInput.parse(input),
        { id: evidence.actorId },
        { prelockedActor: true },
      );
    } else {
      identity = await validateApplicationIdentityCorrection(
        client,
        applicationIdentityCorrectionInput.parse(input),
        { id: evidence.actorId },
      );
    }
    // Names do not replace review evidence. Hold the application lock while
    // capturing the exact panel, votes and qualification evidence the reviewer sees.
    const application = await client.tutorApplication.findUniqueOrThrow({
      where: { id: identity.id },
      include: {
        interviewers: { orderBy: { tutorId: "asc" } },
        votes: { orderBy: { tutorId: "asc" } },
        subjectIntents: { orderBy: { id: "asc" } },
      },
    });
    return capturedTargets({
      TutorApplication: [{ record: application }],
      applicationIdentity: {
        original: identity.original,
        current: identity.current,
        next: identity.next,
        revision: identity.revision,
        policy: identity.policy,
        readiness: identity.readiness,
        provisioning: identity.provisioning,
      },
      ...(includeAuthorityContext
        ? { authorityContext: await authoritySnapshot(client) }
        : {}),
    });
  }

  return null;
}

export async function guardParticipantsWorkflowTarget(
  ctx: TargetCaptureContext,
): Promise<void> {
  const { client, operation, input, fields, evidence } = ctx;

  if (operation === "student.decideAppeal") {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCorrectionAssignments } =
      await import("~/server/recovery/adapters/correction-state");
    await lockCorrectionAssignments(client);
    return;
  }

  if (
    ACCOUNT_PROFILE_TARGET_OPERATIONS.has(operation) &&
    typeof fields.userId === "string"
  ) {
    if (!evidence.prelockedScope) {
      if (
        operation === "admin.updateAccountAcademics" ||
        operation === "admin.setUserCanTutor" ||
        operation === "admin.setMemberships" ||
        operation === "departure.setState"
      ) {
        await lockEntity(client, "program:period");
      }
      await lockUsernameNamespace(client);
      if (operation === "admin.setMemberships")
        await lockEntity(client, "program:leadership");
      await lockEntity(client, `account-profile:${fields.userId}`);
      await client.$queryRaw`SELECT id FROM "User" WHERE id = ${fields.userId} FOR UPDATE`;
    }
    if (operation === "admin.updateAccountAcademics") {
      const term = await client.term.findFirst({
        where: { active: true },
        select: { schoolYear: true },
      });
      if (fields.status === "REPORTED" && !term) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "PROFILE_NO_CURRENT_YEAR",
        });
      }
      if (
        fields.expectedSchoolYear !== undefined &&
        fields.expectedSchoolYear !== (term?.schoolYear ?? null)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "PROFILE_PROGRAM_YEAR_CHANGED",
        });
      }
      const currentUser = await client.user.findUnique({
        where: { id: fields.userId },
        select: {
          profileVersion: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
      if (currentUser?.mergedIntoId || currentUser?.recoveryVoidedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Cannot update academics for a retired or recovery-voided account.",
        });
      }
      if (
        typeof fields.expectedProfileVersion === "number" &&
        currentUser?.profileVersion !== fields.expectedProfileVersion
      ) {
        staleConflict();
      }
    } else if (operation === "admin.setCrewStatus") {
      const currentUser = await client.user.findUnique({
        where: { id: fields.userId },
        select: {
          role: true,
          crewStatus: true,
          profileVersion: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          suspendedAt: true,
        },
      });
      if (currentUser?.mergedIntoId || currentUser?.recoveryVoidedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Retired or voided accounts cannot be modified.",
        });
      }
      if (currentUser?.suspendedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Suspended accounts cannot change crew status.",
        });
      }
      if (currentUser?.role === "VIEWER") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Viewer cannot be a Crew member.",
        });
      }
      if (
        (typeof fields.expectedProfileVersion === "number" &&
          currentUser?.profileVersion !== fields.expectedProfileVersion) ||
        (fields.expectedStatus !== undefined &&
          currentUser?.crewStatus !== fields.expectedStatus)
      ) {
        staleConflict();
      }
      if (currentUser && fields.status === "ACTIVE") {
        const { assertFeatureEnabled } =
          await import("~/server/program/features");
        await assertFeatureEnabled(client, "CREW");
        const { requireSchoolParticipation } =
          await import("~/server/school-departure");
        await requireSchoolParticipation(client, fields.userId);
      }
    } else if (
      operation === "admin.suspendUser" ||
      operation === "admin.reinstateUser"
    ) {
      const currentUser = await client.user.findUnique({
        where: { id: fields.userId },
        select: {
          profileVersion: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          role: true,
        },
      });
      if (currentUser?.mergedIntoId || currentUser?.recoveryVoidedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            operation === "admin.suspendUser"
              ? "Cannot suspend a retired or recovery-voided account."
              : "Cannot reinstate a retired or recovery-voided account.",
        });
      }
      if (
        typeof fields.expectedProfileVersion === "number" &&
        currentUser?.profileVersion !== fields.expectedProfileVersion
      ) {
        staleConflict();
      }
      if (
        operation === "admin.suspendUser" &&
        currentUser &&
        currentUser.role !== "VIEWER"
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only Viewer accounts can be suspended.",
        });
      }
    } else if (operation === "admin.setMemberships") {
      const currentUser = await client.user.findUnique({
        where: { id: fields.userId },
        select: {
          role: true,
          profileVersion: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          suspendedAt: true,
          tuteeMember: true,
          canTranslate: true,
          crewStatus: true,
          tutorId: true,
          tutorAccessRevoked: true,
          tutor: { select: { status: true } },
        },
      });
      if (
        currentUser?.mergedIntoId ||
        currentUser?.recoveryVoidedAt ||
        currentUser?.suspendedAt
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Retired, recovery-voided, or suspended accounts cannot change memberships.",
        });
      }
      if (
        typeof fields.expectedProfileVersion === "number" &&
        currentUser?.profileVersion !== fields.expectedProfileVersion
      ) {
        staleConflict();
      }
      const requestedMembership =
        fields.membership && typeof fields.membership === "object"
          ? (fields.membership as Record<string, unknown>)
          : null;
      const currentMembership = currentUser
        ? accountMembership(currentUser)
        : null;
      if (
        currentMembership &&
        requestedMembership &&
        ((requestedMembership.tutee === true && !currentMembership.tutee) ||
          (requestedMembership.translator === true &&
            !currentMembership.translator) ||
          (requestedMembership.crew === true && !currentMembership.crew) ||
          (requestedMembership.tutor === true && !currentMembership.tutor))
      ) {
        const { requireSchoolParticipation } =
          await import("~/server/school-departure");
        await requireSchoolParticipation(client, fields.userId);
      }
    } else if (typeof fields.expectedProfileVersion === "number") {
      const currentUser = await client.user.findUnique({
        where: { id: fields.userId },
        select: { profileVersion: true },
      });
      if (currentUser?.profileVersion !== fields.expectedProfileVersion) {
        staleConflict();
      }
    }
    return;
  }

  if (
    operation === "admin.decideAppeal" &&
    typeof fields.expectedAuthorityRevision === "number"
  ) {
    const {
      lockAccountAppealDecisionReview,
      parseAccountAppealDecisionReview,
    } = await import("~/server/account-appeals");
    if (evidence.prelockedScope) {
      await lockAccountAppealDecisionReview(
        client,
        parseAccountAppealDecisionReview(input),
        evidence.actorId,
        { prelockedProfiles: true },
      );
    } else {
      await lockAccountAppealDecisionReview(
        client,
        parseAccountAppealDecisionReview(input),
      );
    }
    return;
  }

  if (
    operation === "admin.setApplicationInvalidity" &&
    typeof fields.id === "string"
  ) {
    await lockUsernameNamespace(client);
    const { lockApplicationReview } =
      await import("~/server/request-invalidity");
    await lockApplicationReview(client, fields.id);
    const app = await client.tutorApplication.findUnique({
      where: { id: fields.id },
      select: { invalidityVersion: true },
    });
    if (!app) throw new TRPCError({ code: "NOT_FOUND" });
    if (
      typeof fields.expectedInvalidityVersion === "number" &&
      app.invalidityVersion !== fields.expectedInvalidityVersion
    ) {
      staleConflict();
    }
    return;
  }

  if (
    operation === "admin.setSignupInvalidity" &&
    typeof fields.id === "string"
  ) {
    await lockUsernameNamespace(client);
    const { lockLegacySignupReview } =
      await import("~/server/request-invalidity");
    await lockLegacySignupReview(client, fields.id);
    const tutee = await client.tutee.findUnique({
      where: { id: fields.id },
      select: { id: true },
    });
    if (!tutee) throw new TRPCError({ code: "NOT_FOUND" });
    const review = await client.tuteeRequestInvalidity.findUnique({
      where: { tuteeId: fields.id },
      select: { invalidityVersion: true },
    });
    if (
      typeof fields.expectedInvalidityVersion === "number" &&
      (review?.invalidityVersion ?? 0) !== fields.expectedInvalidityVersion
    ) {
      staleConflict();
    }
    return;
  }

  if (
    operation === "studentWorkflow.setRequestInvalidity" &&
    typeof fields.id === "string"
  ) {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const initial = await client.studentSurvey.findUnique({
      where: { id: fields.id },
      select: { id: true, email: true },
    });
    if (!initial) throw new TRPCError({ code: "NOT_FOUND" });
    const { lockStudentRequestReview } =
      await import("~/server/request-invalidity");
    await lockStudentRequestReview(client, initial);
    const survey = await client.studentSurvey.findUnique({
      where: { id: fields.id },
      select: { invalidityVersion: true },
    });
    if (!survey) throw new TRPCError({ code: "NOT_FOUND" });
    if (
      typeof fields.expectedInvalidityVersion === "number" &&
      survey.invalidityVersion !== fields.expectedInvalidityVersion
    ) {
      staleConflict();
    }
    return;
  }

  if (
    operation === "studentWorkflow.resolveSignupAppeal" &&
    typeof fields.id === "string"
  ) {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const first = await client.studentSignupAppeal.findUnique({
      where: { id: fields.id },
      select: { id: true, surveyId: true },
    });
    if (!first) throw new TRPCError({ code: "NOT_FOUND" });
    const initialSurvey = await client.studentSurvey.findUnique({
      where: { id: first.surveyId },
      select: { id: true, email: true },
    });
    if (initialSurvey) {
      const { lockStudentRequestReview } =
        await import("~/server/request-invalidity");
      await lockStudentRequestReview(client, initialSurvey);
    }
    if (typeof fields.expectedInvalidityVersion === "number") {
      const [appeal, survey] = await Promise.all([
        client.studentSignupAppeal.findUnique({
          where: { id: fields.id },
          select: { state: true, invalidityVersion: true },
        }),
        client.studentSurvey.findUnique({
          where: { id: first.surveyId },
          select: { invalidatedAt: true, invalidityVersion: true },
        }),
      ]);
      if (
        !appeal ||
        !survey ||
        appeal.state !== "PENDING" ||
        !survey.invalidatedAt ||
        survey.invalidityVersion !== fields.expectedInvalidityVersion ||
        appeal.invalidityVersion !== survey.invalidityVersion
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This request's status changed. Reload and try again.",
        });
      }
    }
    return;
  }

  if (
    (operation === "studentWorkflow.headEditSignup" ||
      operation === "studentWorkflow.headUnassign") &&
    typeof fields.id === "string"
  ) {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const initial = await client.studentSurvey.findUnique({
      where: { id: fields.id },
      select: { id: true, email: true },
    });
    if (!initial) throw new TRPCError({ code: "NOT_FOUND" });
    const { lockStudentRequestReview } =
      await import("~/server/request-invalidity");
    await lockStudentRequestReview(client, initial);
    const survey = await client.studentSurvey.findUnique({
      where: { id: fields.id },
      select: { currentVersion: true, intakeTermId: true },
    });
    if (!survey) throw new TRPCError({ code: "NOT_FOUND" });
    if (
      typeof fields.expectedVersion === "number" &&
      survey.currentVersion !== fields.expectedVersion
    ) {
      staleConflict();
    }
    if (operation === "studentWorkflow.headEditSignup") {
      const answers =
        fields.answers &&
        typeof fields.answers === "object" &&
        !Array.isArray(fields.answers)
          ? (fields.answers as Record<string, unknown>)
          : null;
      if (
        typeof answers?.expectedTermId === "string" &&
        answers.expectedTermId.length > 0 &&
        survey.intakeTermId !== answers.expectedTermId
      ) {
        staleConflict();
      }
    }
    return;
  }

  if (
    operation === "corrections.correctAttendance" &&
    typeof fields.id === "string"
  ) {
    if (!evidence.prelockedScope) {
      const { lockAttendanceSchedule } =
        await import("~/server/attendance-schedule");
      await lockAttendanceSchedule(client);
    }
    const selected = await client.session.findUnique({
      where: { id: fields.id },
      select: { id: true, mergeGroupId: true },
    });
    const primaryId = selected?.mergeGroupId ?? fields.id;
    await lockEntity(client, `attendance-correction:${primaryId}`);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const primary = await client.session.findUnique({
        where: { id: primaryId },
        select: { updatedAt: true },
      });
      if (!primary || toTimestampMs(primary.updatedAt) !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Attendance changed. Reload before correcting it.",
        });
      }
    }
    return;
  }

  if (
    operation === "corrections.correctPatrol" &&
    typeof fields.id === "string"
  ) {
    if (!evidence.prelockedScope) {
      const { lockAttendanceSchedule } =
        await import("~/server/attendance-schedule");
      await lockAttendanceSchedule(client);
    }
    const author = await client.patrol.findUnique({
      where: { id: fields.id },
      select: { crewUserId: true },
    });
    if (author && !evidence.prelockedScope) {
      const { lockPatrolCreditOwner } =
        await import("~/server/crew/patrol-credit");
      await lockPatrolCreditOwner(client, author.crewUserId, true);
    }
    await lockEntity(client, `patrol:${fields.id}`);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const patrol = await client.patrol.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!patrol || toTimestampMs(patrol.updatedAt) !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Patrol changed. Reload before correcting it.",
        });
      }
    }
    return;
  }

  if (operation === "admin.reviewCard" && typeof fields.id === "string") {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCorrectionAssignments } =
      await import("~/server/recovery/adapters/correction-state");
    await lockCorrectionAssignments(client);
    const cardMeta = await client.disciplinaryCard.findUnique({
      where: { id: fields.id },
      select: { tuteeId: true },
    });
    if (cardMeta)
      await lockTuteeScopeInCanonicalOrder(client, cardMeta.tuteeId);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const card = await client.disciplinaryCard.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!card || toTimestampMs(card.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
    return;
  }

  if (operation === "admin.createTutor") {
    const graduated = fields.academicallyGraduated === true;
    const gradeLevel =
      typeof fields.gradeLevel === "number" ? fields.gradeLevel : null;
    if (graduated && gradeLevel != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Graduated cannot have a current grade.",
      });
    }
    const { configuredNewNames } = await import("~/server/program/name-fields");
    const { assertPrimaryName, assertOfferedGrade } =
      await import("~/server/program/profile-policy");
    const configured = await configuredNewNames(
      client,
      {
        firstName:
          typeof fields.firstName === "string" ? fields.firstName : undefined,
        lastName:
          typeof fields.lastName === "string" ? fields.lastName : undefined,
        preferredName:
          typeof fields.preferredName === "string"
            ? fields.preferredName
            : null,
        alternativeNames:
          typeof fields.alternativeNames === "string"
            ? fields.alternativeNames
            : null,
      },
      "TUTOR",
      true,
    );
    await assertPrimaryName(
      client,
      `${configured.firstName ?? (typeof fields.firstName === "string" ? fields.firstName : "")} ${configured.lastName ?? (typeof fields.lastName === "string" ? fields.lastName : "")}`,
    );
    await assertOfferedGrade(client, gradeLevel);
    return;
  }

  if (operation === "admin.createTutee") {
    const graduated = fields.academicallyGraduated === true;
    const rawGrade =
      typeof fields.gradeLevel === "string" ? fields.gradeLevel : null;
    if (graduated && rawGrade != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Graduated cannot have a current grade.",
      });
    }
    const { configuredNewNames, configuredLegacyIntakeName } =
      await import("~/server/program/name-fields");
    const { assertPrimaryName, assertOfferedGrade } =
      await import("~/server/program/profile-policy");
    const { fullPersonName } = await import("~/lib/person-name");
    const { normalizeGrade } = await import("~/lib/academics");
    let englishName =
      typeof fields.englishName === "string" ? fields.englishName : "";
    if (
      fields.firstName !== undefined ||
      fields.lastName !== undefined ||
      fields.preferredName !== undefined
    ) {
      const names = await configuredNewNames(
        client,
        {
          firstName:
            typeof fields.firstName === "string" ? fields.firstName : undefined,
          lastName:
            typeof fields.lastName === "string" ? fields.lastName : undefined,
          preferredName:
            typeof fields.preferredName === "string"
              ? fields.preferredName
              : null,
          alternativeNames:
            typeof fields.alternativeNames === "string"
              ? fields.alternativeNames
              : null,
        },
        "STUDENT",
        true,
      );
      englishName = fullPersonName(names);
    } else {
      englishName = await configuredLegacyIntakeName(
        client,
        englishName,
        "STUDENT",
      );
    }
    await assertPrimaryName(client, englishName);
    await assertOfferedGrade(client, normalizeGrade(rawGrade).gradeLevel);
    return;
  }

  if (operation === "admin.updateTutor" && typeof fields.id === "string") {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
      const linked =
        typeof client.user?.findFirst === "function"
          ? await client.user.findFirst({
              where: {
                tutorId: fields.id,
                mergedIntoId: null,
                recoveryVoidedAt: null,
              },
              select: { id: true },
            })
          : null;
      if (linked) {
        const { lockAccountProfile } =
          await import("~/server/account-profile-lock");
        await lockAccountProfile(client, linked.id);
      }
    }
    const { lockCorrectionAssignments } =
      await import("~/server/recovery/adapters/correction-state");
    await lockCorrectionAssignments(client);
    await lockEntity(client, `tutor:${fields.id}`);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutor = await client.tutor.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!tutor || toTimestampMs(tutor.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
    return;
  }

  if (operation === "admin.updateTutee" && typeof fields.id === "string") {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
      const linked =
        typeof client.user?.findFirst === "function"
          ? await client.user.findFirst({
              where: {
                studentId: fields.id,
                mergedIntoId: null,
                recoveryVoidedAt: null,
              },
              select: { id: true },
            })
          : null;
      if (linked) {
        const { lockAccountProfile } =
          await import("~/server/account-profile-lock");
        await lockAccountProfile(client, linked.id);
      }
    }
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const { lockSessionPlanning } = await import("~/server/session-planning");
    await lockSessionPlanning(client);
    const signup =
      typeof client.studentSurvey?.findUnique === "function"
        ? await client.studentSurvey.findUnique({
            where: { tuteeId: fields.id },
            select: { id: true, email: true },
          })
        : null;
    if (signup) {
      const { lockStudentRequestReview } =
        await import("~/server/request-invalidity");
      await lockStudentRequestReview(client, signup);
    }
    await lockEntity(client, `tutee:${fields.id}`);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutee = await client.tutee.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!tutee || toTimestampMs(tutee.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
    return;
  }

  if (
    operation === "admin.assignTuteeToTutor" &&
    typeof fields.tuteeId === "string"
  ) {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const { lockTuteeReviewsInOrder } = await import("~/server/request-review");
    await lockTuteeReviewsInOrder(client, [fields.tuteeId]);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutee = await client.tutee.findUnique({
        where: { id: fields.tuteeId },
        select: { updatedAt: true },
      });
      if (!tutee || toTimestampMs(tutee.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
    return;
  }

  if (
    operation === "admin.assignSignup" &&
    typeof fields.tuteeId === "string"
  ) {
    await lockEntity(client, "program:period");
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const { lockLegacySignupReview, lockStudentRequestReview } =
      await import("~/server/request-invalidity");
    const signup =
      typeof client.studentSurvey?.findUnique === "function"
        ? await client.studentSurvey.findUnique({
            where: { tuteeId: fields.tuteeId },
            select: { id: true, email: true },
          })
        : null;
    if (signup) await lockStudentRequestReview(client, signup);
    else await lockLegacySignupReview(client, fields.tuteeId);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutee = await client.tutee.findUnique({
        where: { id: fields.tuteeId },
        select: { status: true, updatedAt: true },
      });
      if (
        tutee?.status !== "PENDING" ||
        toTimestampMs(tutee.updatedAt) !== expectedTime
      ) {
        staleConflict();
      }
    }
    return;
  }

  if (operation === "admin.setTuteeStatus" && typeof fields.id === "string") {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCorrectionAssignments } =
      await import("~/server/recovery/adapters/correction-state");
    await lockCorrectionAssignments(client);
    await lockTuteeScopeInCanonicalOrder(client, fields.id);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutee = await client.tutee.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!tutee || toTimestampMs(tutee.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
    return;
  }

  if (operation === "admin.declineSignup" && typeof fields.id === "string") {
    await lockEntity(client, "program:period");
    await lockUsernameNamespace(client);
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const { lockSessionPlanning } = await import("~/server/session-planning");
    await lockSessionPlanning(client);
    const { lockLegacySignupReview } =
      await import("~/server/request-invalidity");
    await lockLegacySignupReview(client, fields.id);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutee = await client.tutee.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!tutee || toTimestampMs(tutee.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
    return;
  }

  if (
    (operation === "admin.assignInterviewers" ||
      operation === "tutor.decideInterview") &&
    typeof fields.applicationId === "string"
  ) {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    if (operation === "admin.assignInterviewers") {
      const { lockCorrectionAssignments } =
        await import("~/server/recovery/adapters/correction-state");
      await lockCorrectionAssignments(client);
    }
    if (operation === "tutor.decideInterview") {
      const { lockPolicy } = await import("~/server/policy-acceptance");
      await lockPolicy(client, "tutor-policy");
      const { lockCatalogue } = await import("~/server/qualifications");
      await lockCatalogue(client);
      const { lockSessionPlanning } = await import("~/server/session-planning");
      await lockSessionPlanning(client);
    }
    const { lockApplicationReview } =
      await import("~/server/request-invalidity");
    await lockApplicationReview(client, fields.applicationId);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const app = await client.tutorApplication.findUnique({
        where: { id: fields.applicationId },
        select: { updatedAt: true },
      });
      if (!app || toTimestampMs(app.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
    return;
  }

  if (
    operation === "admin.setApplicationStatus" &&
    typeof fields.id === "string"
  ) {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCorrectionAssignments } =
      await import("~/server/recovery/adapters/correction-state");
    await lockCorrectionAssignments(client);
    const { lockApplicationReview } =
      await import("~/server/request-invalidity");
    await lockApplicationReview(client, fields.id);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const app = await client.tutorApplication.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!app || toTimestampMs(app.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
    return;
  }

  if (
    (operation === "admin.cancelTuteeOptOut" ||
      operation === "admin.reinstateTutee") &&
    typeof fields.requestId === "string" &&
    !approvalScope.getStore()
  ) {
    const removalRequest = await client.tuteeRemovalRequest.findUnique({
      where: { id: fields.requestId },
      select: { id: true },
    });
    if (!removalRequest) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutee removal request not found.",
      });
    }
    return;
  }

  if (
    operation === "admin.deleteTutee" &&
    typeof fields.id === "string" &&
    !approvalScope.getStore()
  ) {
    const tutee = await client.tutee.findUnique({
      where: { id: fields.id },
      select: { id: true },
    });
    if (!tutee) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutee not found.",
      });
    }
  }
}

export async function expandParticipantsWorkflowIds(
  ctx: TargetCaptureContext,
  ids: Map<string, Set<string>>,
): Promise<void> {
  const { client, operation, primary, fields, evidence } = ctx;

  if (
    evidence.includeAuthorityContext &&
    operation === "interviewManagement.complete"
  ) {
    const applicationId = z.string().parse(fields.applicationId);
    const application = await client.tutorApplication.findUnique({
      where: { id: applicationId },
      include: { interviewers: true },
    });
    if (!application) {
      if (approvalScope.getStore()) return;
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Application not found.",
      });
    }
    const { interviewServiceContext } =
      await import("~/server/interview-hours");
    const service = await interviewServiceContext(
      client,
      applicationId,
      application,
    );
    reviewInterviewCompletion(
      application,
      service,
      interviewCompletionInput.parse(fields),
    );
    // Removed recipients still belong to the proposed correction's before
    // evidence. Capture their identities/source rows, even when absent from both
    // the new attendance selection and the current voting panel.
    const tutors = ids.get("Tutor") ?? new Set<string>();
    for (const tutorId of service.eligibleTutorIds) tutors.add(tutorId);
    ids.set("Tutor", tutors);
  }

  if (
    evidence.includeReviewPresentation &&
    operation === "corrections.correctAttendance"
  ) {
    // The correction owns a combined attendance block. Capture the same union
    // the executor validates, so sibling students cannot look newly added.
    const selected = await client.session.findUnique({
      where: { id: z.string().parse(fields.id) },
      select: { id: true, mergeGroupId: true },
    });
    if (selected) {
      const primaryId = selected.mergeGroupId ?? selected.id;
      const sessions = await client.session.findMany({
        where: { OR: [{ id: primaryId }, { mergeGroupId: primaryId }] },
        select: { id: true },
      });
      ids.set("Session", new Set(sessions.map((row) => row.id)));
    }
  }

  if (
    evidence.includeAuthorityContext &&
    primary === "TutorApplication" &&
    ids.get("TutorApplication")?.size
  ) {
    const assignments = await client.interviewAssignment.findMany({
      where: { applicationId: { in: [...ids.get("TutorApplication")!] } },
      select: { tutorId: true },
    });
    const tutors = ids.get("Tutor") ?? new Set<string>();
    for (const row of assignments) tutors.add(row.tutorId);
    if (tutors.size) ids.set("Tutor", tutors);
  }

  if (evidence.includeAuthorityContext && ids.get("TutorMeeting")?.size) {
    const participants = await client.meetingAttendance.findMany({
      where: { meetingId: { in: [...ids.get("TutorMeeting")!] } },
      select: { tutorId: true },
    });
    const tutors = ids.get("Tutor") ?? new Set<string>();
    for (const row of participants) tutors.add(row.tutorId);
    if (tutors.size) ids.set("Tutor", tutors);
  }

  if (
    operation === "admin.requeueTutorTutees" &&
    typeof fields.tutorId === "string"
  ) {
    const pairings = await client.pairing.findMany({
      where: { tutorId: fields.tutorId },
      select: { id: true, tutees: { select: { tuteeId: true } } },
    });
    if (pairings.length) {
      const pairingIds = ids.get("Pairing") ?? new Set<string>();
      const tuteeIds = ids.get("Tutee") ?? new Set<string>();
      for (const pairing of pairings) {
        pairingIds.add(pairing.id);
        for (const link of pairing.tutees) tuteeIds.add(link.tuteeId);
      }
      ids.set("Pairing", pairingIds);
      if (tuteeIds.size) ids.set("Tutee", tuteeIds);
    }
  }

  if (primary === "TutorStatusRequest") {
    const statusRequest = await client.tutorStatusRequest.findUnique({
      where: { id: z.string().parse(fields.requestId) },
    });
    if (statusRequest) {
      const tutors = ids.get("Tutor") ?? new Set<string>();
      tutors.add(statusRequest.tutorId);
      ids.set("Tutor", tutors);
      const owner =
        typeof client.user?.findUnique === "function"
          ? await client.user.findUnique({
              where: { tutorId: statusRequest.tutorId },
              select: { id: true },
            })
          : null;
      if (owner) {
        const users = ids.get("User") ?? new Set<string>();
        users.add(owner.id);
        ids.set("User", users);
      }
    }
  }

  if (primary === "CrewStatusRequest") {
    const statusRequest = await client.crewStatusRequest.findUnique({
      where: { id: z.string().parse(fields.requestId) },
    });
    if (statusRequest) {
      const users = ids.get("User") ?? new Set<string>();
      users.add(statusRequest.userId);
      ids.set("User", users);
    }
  }

  if (primary === "SessionFlag") {
    const flag = await client.sessionFlag.findUnique({
      where: { id: z.string().parse(fields.flagId) },
      select: {
        sessionId: true,
        tutorId: true,
        session: { select: { id: true, mergeGroupId: true } },
      },
    });
    if (flag) {
      const primarySessionId = flag.session?.mergeGroupId ?? flag.sessionId;
      const blockSessions =
        typeof client.session?.findMany === "function"
          ? await client.session.findMany({
              where: {
                OR: [
                  { id: primarySessionId },
                  { mergeGroupId: primarySessionId },
                ],
              },
              select: { id: true },
            })
          : [];
      const sessions = ids.get("Session") ?? new Set<string>();
      sessions.add(flag.sessionId);
      for (const session of blockSessions) sessions.add(session.id);
      ids.set("Session", sessions);
      if (flag.tutorId) {
        const tutors = ids.get("Tutor") ?? new Set<string>();
        tutors.add(flag.tutorId);
        ids.set("Tutor", tutors);
      }
    }
  }

  if (primary === "TuteeRemovalRequest") {
    const removal = await client.tuteeRemovalRequest.findUnique({
      where: { id: z.string().parse(fields.requestId) },
    });
    if (removal) ids.set("Tutee", new Set([removal.tuteeId]));
  }

  if (primary === "AccountAppeal") {
    const appeal = await client.accountAppeal.findUnique({
      where: { id: z.string().parse(fields.appealId) },
    });
    if (appeal) ids.set("User", new Set([appeal.userId]));
  }

  if (primary === "StudentSignupAppeal") {
    const appeal = await client.studentSignupAppeal.findUnique({
      where: { id: z.string().parse(fields.id) },
    });
    if (appeal) ids.set("StudentSurvey", new Set([appeal.surveyId]));
  }
}

export async function captureParticipantsWorkflowPreAuthorityTargets(
  ctx: TargetCaptureContext,
  ids: Map<string, Set<string>>,
  targets: Record<string, unknown>,
): Promise<void> {
  const { client, operation, primary, fields, evidence } = ctx;

  // Other student decisions still review exactly one request or assignment.
  if (primary === "StudentRequestReview") {
    const review = await client.studentRequestReview.findUnique({
      where: { id: z.string().parse(fields.id) },
    });
    if (review?.surveyId) ids.set("StudentSurvey", new Set([review.surveyId]));
    if (review?.pairingId) ids.set("Pairing", new Set([review.pairingId]));
    if (review?.legacyTuteeId)
      ids.set("Tutee", new Set([review.legacyTuteeId]));
    if (fields.approve === true && review?.kind === "STUDENT_ABORT") {
      const { lockQuarterWithdrawalScope } =
        await import("~/server/student-quarter-withdrawal");
      let scope;
      if (evidence.prelockedScope) {
        scope = await lockQuarterWithdrawalScope(
          client,
          { reviewId: review.id },
          { prelockedProfiles: true },
        );
      } else {
        scope = await lockQuarterWithdrawalScope(client, {
          reviewId: review.id,
        });
      }
      // Capture the complete consequence while the same scope locks protect
      // proposal creation and replay. A pre-upgrade proposal lacks this
      // evidence and must be reviewed again before a wider decision.
      targets.studentQuarterWithdrawal = {
        ...scope.evidence,
        enrollmentCount: scope.surveys.length + scope.manual.length,
      };
    }
  }

  const surveyIds = ids.get("StudentSurvey");
  if (surveyIds?.size) {
    const surveys = await client.studentSurvey.findMany({
      where: { id: { in: [...surveyIds] } },
      select: { tuteeId: true },
    });
    const tutees = ids.get("Tutee") ?? new Set<string>();
    for (const survey of surveys)
      if (survey.tuteeId) tutees.add(survey.tuteeId);
    if (tutees.size) ids.set("Tutee", tutees);
  }

  if (operation === "admin.declineSignup" && typeof fields.id === "string") {
    // A pending participation review or publication can appear without changing
    // roster.updatedAt. Approval must review the same exact decline boundary.
    const id = fields.id;
    const [
      reviews,
      removals,
      surveys,
      consolidations,
      attendance,
      publication,
    ] = await Promise.all([
      client.studentRequestReview.findMany({
        where: { legacyTuteeId: id, state: "PENDING" },
        select: { id: true, kind: true, state: true },
        orderBy: { id: "asc" },
      }),
      client.tuteeRemovalRequest.findMany({
        where: { tuteeId: id, state: "PENDING" },
        select: { id: true, kind: true, state: true },
        orderBy: { id: "asc" },
      }),
      client.studentSurvey.findMany({
        where: { tuteeId: id },
        select: { id: true, state: true },
        orderBy: { id: "asc" },
      }),
      client.participantConsolidation.findMany({
        where: {
          kind: "TUTEE",
          active: true,
          OR: [{ sourceId: id }, { targetId: id }],
        },
        orderBy: { sourceId: "asc" },
      }),
      client.sessionTutee.count({ where: { tuteeId: id } }),
      client.sessionPlanParticipant.count({ where: { tuteeId: id } }),
    ]);
    targets.legacySignupDeclineContext = {
      reviews,
      removals,
      surveys,
      consolidations,
      attendance,
      publication,
    };
  }
}

export async function expandDisciplineAppealIds(
  ctx: TargetCaptureContext,
  ids: Map<string, Set<string>>,
): Promise<void> {
  const { client, operation, primary, fields } = ctx;

  if (primary === "StudentAppeal") {
    const appealId = z.string().parse(fields.id);
    let appeal = await client.studentAppeal.findUnique({
      where: { id: appealId },
    });
    if (operation === "student.decideAppeal" && appeal) {
      // program:period, identity:username-namespace, and lockCorrectionAssignments
      // (course-catalogue -> planned-room-schedule -> session-planning) were already
      // acquired earlier in proposalTargets before locking tutee/survey scope here.
      await lockTuteeScopeInCanonicalOrder(client, appeal.studentId);
      appeal = await client.studentAppeal.findUnique({
        where: { id: appealId },
      });
    }
    if (
      operation === "student.decideAppeal" &&
      fields.expectedUpdatedAt !== undefined
    ) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const liveTime =
        appeal?.updatedAt instanceof Date
          ? appeal.updatedAt.getTime()
          : appeal?.updatedAt
            ? new Date(String(appeal.updatedAt)).getTime()
            : null;
      if (appeal?.state !== "PENDING" || liveTime !== expectedTime)
        throw new TRPCError({
          code: "CONFLICT",
          message: "This appeal was already reviewed. Refresh the page.",
        });
    }
    if (appeal) {
      ids.set("DisciplinaryCard", new Set([appeal.cardId]));
      ids.set("Tutee", new Set([appeal.studentId]));
    }
  }

  const cards = ids.get("DisciplinaryCard");
  if (cards?.size) {
    const rows = await client.disciplinaryCard.findMany({
      where: { id: { in: [...cards] } },
      select: { tuteeId: true },
    });
    const tutees = ids.get("Tutee") ?? new Set<string>();
    for (const row of rows) tutees.add(row.tuteeId);
    ids.set("Tutee", tutees);
  }
}

export async function captureParticipantsWorkflowTargets(
  ctx: TargetCaptureContext,
  targets: Record<string, unknown>,
): Promise<void> {
  const { client, operation, fields } = ctx;

  if (operation === "departure.setState") {
    const departure = await client.schoolDeparture.findUnique({
      where: { userId: z.string().parse(fields.userId) },
    });
    if (
      typeof fields.expectedRevision === "number" &&
      (departure?.revision ?? 0) !== fields.expectedRevision
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Departure changed. Reload and review the current record.",
      });
    }
    targets.departure = departure;
  }

  if (operation === "admin.updateAccountAcademics")
    targets.academic = await client.academicProfile.findUnique({
      where: { userId: z.string().parse(fields.userId) },
    });
}
