import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "./transactions";
import { lockUsernameNamespace } from "./auth/username";
import { lockCatalogue } from "./qualifications";
import { lockStudentRequestReview } from "./request-invalidity";
import { assertSignupEditPeriod } from "./student-signup-editor";
import { consumeStudentAction } from "./student-workflow";
import { pairingEvidenceIds } from "./participant-execution";
import { releaseStudentRequestExecution, studentRequestExecutionAssignments } from "./student-request-execution";
import {
  currentStudentSignupPayload,
  studentSignupLocalAnswers,
  studentSignupIntentDigest,
} from "./student-signup-answers";
import { recordDomainAudit } from "./audit/evidence";
import type { Prisma } from "../../generated/prisma";

export const headSignupUnassignInput = z
  .object({
    id: z.string().min(1).max(128),
    pairingId: z.string().min(1).max(128),
    expectedVersion: z.number().int().nonnegative(),
    clientKey: z.string().uuid(),
    signedTicket: z.string().min(1).max(128),
    reason: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();

/** Current public requests require Admin/Head for discretionary removals/course changes. Historical
 * repairs and domain-owned withdrawal, schedule and discipline transitions keep their own rules. */
async function currentPublicSignup(db: DomainDb, tuteeId: string) {
  const survey = await db.studentSurvey.findUnique({ where: { tuteeId } });
  if (survey)
    return (
      survey.state === "OPEN" &&
      !!(
        await db.term.findUnique({
          where: { id: survey.intakeTermId },
          select: { active: true },
        })
      )?.active
    );
  const profile = await db.tutee.findUnique({
    where: { id: tuteeId },
    select: { signupSource: true, intakeTermId: true, status: true },
  });
  if (profile?.signupSource !== "SELF_SERVICE" || profile.status === "INACTIVE")
    return false;
  return (
    !profile.intakeTermId ||
    !!(
      await db.term.findUnique({
        where: { id: profile.intakeTermId },
        select: { active: true },
      })
    )?.active
  );
}

export async function discretionarySignupChange(
  db: DomainDb,
  operation: string,
  raw: unknown,
) {
  const input =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (
    (operation === "admin.updatePairing" ||
      operation === "admin.deletePairing") &&
    typeof input.id === "string"
  ) {
    const pairing = await db.pairing.findUnique({
      where: { id: input.id },
      select: {
        subject: true,
        tutees: { select: { tuteeId: true } },
        term: { select: { active: true } },
      },
    });
    if (!pairing?.term.active) return false;
    const retained = Array.isArray(input.tuteeIds) ? input.tuteeIds : [];
    for (const { tuteeId } of pairing.tutees)
      if (
        (operation === "admin.deletePairing" ||
          pairing.subject !== input.subject ||
          !retained.includes(tuteeId)) &&
        (await currentPublicSignup(db, tuteeId))
      )
        return true;
  }
  if (
    ["admin.updateTutee", "admin.setTuteeStatus", "admin.deleteTutee", "admin.declineSignup"].includes(
      operation,
    ) &&
    typeof input.id === "string" &&
    (await currentPublicSignup(db, input.id))
  ) {
    if (operation === "admin.deleteTutee" || operation === "admin.declineSignup") return true;
    const row = await db.tutee.findUniqueOrThrow({
      where: { id: input.id },
      select: {
        firstChoiceId: true,
        secondChoiceId: true,
        pairings: {
          where: { pairing: { term: { active: true } } },
          select: { pairingId: true },
        },
      },
    });
    return (
      (input.status === "INACTIVE" && row.pairings.length > 0) ||
      (input.firstChoiceId !== undefined &&
        input.firstChoiceId !== row.firstChoiceId) ||
      (input.secondChoiceId !== undefined &&
        input.secondChoiceId !== row.secondChoiceId)
    );
  }
  return false;
}

/** Called again inside the write transaction; middleware classification alone is not a fence. */
export async function assertHeadDiscretionarySignupChange(
  tx: TransactionDb,
  userId: string,
  operation: string,
  input: unknown,
) {
  if (!(await discretionarySignupChange(tx, operation, input))) return;
  const actor = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !["ADMIN", "HEAD"].includes(actor.role) ||
    actor.suspendedAt ||
    actor.mergedIntoId ||
    actor.recoveryVoidedAt
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Only Admin or Head can unassign public signup requests or change their assigned subjects.",
    });
  if (
    operation === "admin.updatePairing" &&
    input &&
    typeof input === "object" &&
    "id" in input &&
    typeof input.id === "string"
  ) {
    const posted = input as Record<string, unknown>;
    const pairing = await tx.pairing.findUniqueOrThrow({
      where: { id: input.id },
      select: { subject: true, tutees: { select: { tuteeId: true } } },
    });
    if (posted.subject !== pairing.subject) {
      const retained = Array.isArray(posted.tuteeIds) ? posted.tuteeIds : [];
      for (const { tuteeId } of pairing.tutees) {
        if (
          !retained.includes(tuteeId) ||
          !(await currentPublicSignup(tx, tuteeId))
        )
          continue;
        const source = await tx.studentSurvey.findUnique({
          where: { tuteeId },
        });
        const answers = source
          ? currentStudentSignupPayload(source)
          : await tx.tutee.findUniqueOrThrow({ where: { id: tuteeId } });
        const choices = [answers.firstChoiceId, answers.secondChoiceId].filter(
          (v): v is string => typeof v === "string",
        );
        const catalog = await tx.subject.findMany({
          where: { id: { in: choices } },
          select: { name: true },
        });
        if (!catalog.some((s) => s.name === posted.subject))
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Use the management signup editor before assigning a subject outside the request choices.",
          });
      }
    }
  }
  // Legacy profile tools cannot strand an assignment outside the source choices.
  // The dedicated management editor explicitly reviews and releases affected links.
  if (
    operation === "admin.updateTutee" &&
    input &&
    typeof input === "object" &&
    "id" in input &&
    typeof input.id === "string"
  ) {
    const posted = input as Record<string, unknown>;
    const source = await tx.studentSurvey.findUnique({
      where: { tuteeId: input.id },
    });
    if (source) {
      const profile = await tx.tutee.findUniqueOrThrow({
        where: { id: input.id },
      });
      const selected = [
        posted.firstChoiceId === undefined
          ? profile.firstChoiceId
          : posted.firstChoiceId,
        posted.secondChoiceId === undefined
          ? profile.secondChoiceId
          : posted.secondChoiceId,
      ];
      const catalog = await tx.subject.findMany({
        where: {
          id: {
            in: selected.filter((v): v is string => typeof v === "string"),
          },
        },
        select: { name: true },
      });
      const assignments = await studentRequestExecutionAssignments(tx, source);
      const pairings = await tx.pairing.findMany({
        where: { id: { in: assignments.map(({ pairingId }) => pairingId) } },
        select: { subject: true },
      });
      if (
        pairings.some(
          (pairing) => !catalog.some((s) => s.name === pairing.subject),
        )
      )
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Use the management signup editor to change assigned choices and confirm which assignments to release.",
        });
    }
  }
}

export async function unassignStudentSignup(
  db: DomainDb,
  userId: string,
  input: z.infer<typeof headSignupUnassignInput>,
) {
  return inTransaction(db, async (tx) => {
    const readActor = () =>
      typeof tx.user?.findUnique === "function"
        ? tx.user.findUnique({
            where: { id: userId },
            include: { schoolDeparture: { select: { reason: true } } },
          })
        : tx.user.findUniqueOrThrow({
            where: { id: userId },
            include: { schoolDeparture: { select: { reason: true } } },
          });
    const assertManagementActor = (
      candidate: Awaited<ReturnType<typeof readActor>>,
    ) => {
      if (
        !candidate ||
        !["ADMIN", "HEAD"].includes(candidate.role) ||
        candidate.suspendedAt ||
        candidate.mergedIntoId ||
        candidate.recoveryVoidedAt ||
        candidate.schoolDeparture?.reason
      )
        throw new TRPCError({ code: "FORBIDDEN" });
      return candidate;
    };
    // Verify live ADMIN/HEAD authority BEFORE acquiring any foreign profile or
    // survey locks or entering checkpoint capture, eliminating pre-auth locks
    // and nonexistent-vs-existing survey existence oracles.
    assertManagementActor(await readActor());
    const {
      withAutomaticRecoveryCheckpoint,
      resolveCheckpointProfileLockIds,
      lockCheckpointActorAndProfiles,
    } = await import("~/server/recovery/checkpoint");
    // Canonical lock order: program:period -> username-namespace ->
    // account-profile:* + User FOR UPDATE (owner + actor sorted) ->
    // course-catalogue -> session-planning -> student-survey:*.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const targetOwnerIds = await resolveCheckpointProfileLockIds(
      tx,
      "STUDENT_WORKFLOW",
      input.id,
      undefined,
      userId,
    );
    await lockCheckpointActorAndProfiles(tx, userId, targetOwnerIds);
    // Re-verify live authority under actor lock BEFORE checking survey existence
    // or entering checkpoint capture so concurrent demotion fails with FORBIDDEN
    // and missing surveys return clean NOT_FOUND instead of raw P2025.
    assertManagementActor(await readActor());
    const preflight = await tx.studentSurvey.findUnique({
      where: { id: input.id },
      select: { id: true },
    });
    if (!preflight) throw new TRPCError({ code: "NOT_FOUND" });
    return withAutomaticRecoveryCheckpoint(
      tx,
      { adapter: "STUDENT_WORKFLOW", sourceId: input.id },
      { id: userId },
      async () => {
        await lockCatalogue(tx);
        const source = await tx.studentSurvey.findUnique({
          where: { id: input.id },
        });
        if (!source) throw new TRPCError({ code: "NOT_FOUND" });
        await lockStudentRequestReview(tx, source);
        const row = await tx.studentSurvey.findUnique({
          where: { id: input.id },
        });
        if (!row) throw new TRPCError({ code: "NOT_FOUND" });
        const actor = assertManagementActor(await readActor());
        const inputHash = studentSignupIntentDigest({
          operation: "headUnassign",
          id: input.id,
          pairingId: input.pairingId,
          expectedVersion: input.expectedVersion,
        });
        const prior = await tx.studentSignupRevision.findUnique({
          where: {
            surveyId_actorUserId_clientKey: {
              surveyId: row.id,
              actorUserId: userId,
              clientKey: input.clientKey,
            },
          },
        });
        if (prior) {
          if (prior.inputHash !== inputHash)
            throw new TRPCError({
              code: "CONFLICT",
              message: "SIGNUP_RETRY_CHANGED",
            });
          return { ok: true, version: prior.version };
        }
        await assertSignupEditPeriod(tx, row);
        if (row.currentVersion !== input.expectedVersion)
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This changed since you loaded it — refresh and try again.",
          });
        if (
          !row.tuteeId ||
          !(await studentRequestExecutionAssignments(tx, row)).some(
            ({ pairingId }) => pairingId === input.pairingId,
          )
        )
          throw new TRPCError({
            code: "CONFLICT",
            message: "The assignment changed. Reload the request.",
          });
        await consumeStudentAction(
          tx,
          input.signedTicket,
          userId,
          "SIGNUP_UNASSIGN",
          `${row.id}:${input.pairingId}`,
        );
        await releaseStudentRequestExecution(tx, row, { pairingId: input.pairingId, unassignedStatus: "PENDING" });
        const relatedPairingIds = await pairingEvidenceIds(tx, [input.pairingId]);
        await tx.studentRequestReview.updateMany({
          where: {
            surveyId: row.id,
            pairingId: { in: relatedPairingIds },
            kind: { in: ["SCHEDULE_CONFLICT", "SUBJECT_DROP"] },
            state: "PENDING",
          },
          data: {
            state: "DENIED",
            resolvedAt: new Date(),
            resolvedByUserId: userId,
          },
        });
        const version = row.currentVersion + 1;
        const answers = studentSignupLocalAnswers(
          currentStudentSignupPayload(row),
        ) as Prisma.InputJsonObject;
        await tx.studentSignupRevision.create({
          data: {
            surveyId: row.id,
            expectedVersion: row.currentVersion,
            version,
            actorUserId: userId,
            actorUserName: actor.name,
            clientKey: input.clientKey,
            inputHash,
            answers,
          },
        });
        // Releasing an assignment bumps the version fence without altering signup answers or editedAt.
        await tx.studentSurvey.update({
          where: { id: row.id },
          data: {
            currentPayload: answers,
            currentVersion: version,
          },
        });
        await recordDomainAudit(tx, {
          operation: "studentWorkflow.headUnassign",
          entity: "StudentSurvey",
          entityId: row.id,
          action: "Management released current signup assignment",
          before: { currentVersion: row.currentVersion },
          after: { currentVersion: version },
          reason: input.reason,
          effects: {
            removedPairingId: input.pairingId,
            sessionsPreserved: true,
            priorityPreserved: true,
          },
        });
        return { ok: true, version };
      },
      { allowedRoles: ["ADMIN", "HEAD"], prelockedProfiles: true },
    );
  });
}
