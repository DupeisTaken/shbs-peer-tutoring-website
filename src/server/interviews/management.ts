import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import type { Prisma } from "../../../generated/prisma";
import { tutorDirectoryHref } from "~/lib/tutor-directory-link";
import { safeAuditSnapshot } from "~/server/audit/evidence";
import { MAX_CODE_ATTEMPTS } from "~/server/auth/registration";
import { lockUsernameNamespace } from "~/server/auth/username";
import {
  type interviewCompletionInput,
  interviewServiceContext,
  reviewInterviewCompletion,
  writeInterviewCompletion,
} from "~/server/interview-hours";
import { validatePanel } from "~/server/interviews";
import { assertFeatureEnabled } from "~/server/program/features";
import { approveQualification, lockCatalogue } from "~/server/qualifications";
import {
  assertRequestProcessable,
  lockApplicationReview,
} from "~/server/request-invalidity";
import { inTransaction, type DomainDb } from "~/server/transactions";

export type InterviewOptionsFilterInput = {
  applicationId?: string;
  completion: "OPEN" | "COMPLETED" | "ALL";
  status: "" | "PENDING" | "INTERVIEW" | "ACCEPTED" | "REJECTED" | "RECALLED";
  search: string;
};

/** Pure queue filter for Interview Records so OPEN excludes terminal no-interview
 * qualifications (direct approvals and administrative closures) while keeping
 * them in ALL and preserving real rejected interviews that need service follow-up. */
export function buildInterviewOptionsWhere(
  input: InterviewOptionsFilterInput,
): Prisma.TutorApplicationWhereInput {
  return {
    ...(input.applicationId ? { id: input.applicationId } : {}),
    // Include waiting applicants so staff can reach panel setup from this queue.
    AND: [
      // Status intersects the completion scope; it must not overwrite OPEN's recalled exclusion.
      ...(input.status ? [{ status: input.status }] : []),
      {
        OR: [
          { interviewers: { some: {} } },
          { status: { in: ["PENDING", "INTERVIEW"] } },
          // Retained evidence still belongs to history after a panelist leaves.
          { interviewCompletedAt: { not: null } },
          { interviewAt: { not: null } },
          { votes: { some: {} } },
          { decidedByTutorId: { not: null } },
          { decisionComment: { not: null } },
        ],
      },
    ],
    ...(input.completion === "OPEN"
      ? {
          interviewCompletedAt: null,
          status: { not: "RECALLED" },
          invalidatedAt: null,
          // A direct subject approval or administrative closure resolves the
          // qualification request without interview work. Its decision note
          // remains history in ALL, not unfinished interview service.
          // Retain genuine interview evidence, including legacy follow-up.
          NOT: {
            type: { not: "INITIAL" },
            status: { in: ["ACCEPTED", "REJECTED"] },
            interviewers: { none: {} },
            interviewAt: null,
            votes: { none: {} },
            decidedByTutorId: null,
          },
        }
      : input.completion === "COMPLETED"
        ? { interviewCompletedAt: { not: null } }
        : {}),
    ...(input.search
      ? {
          OR: [
            { name: { contains: input.search, mode: "insensitive" } },
            { email: { contains: input.search, mode: "insensitive" } },
            {
              interviewers: {
                some: {
                  tutor: {
                    englishName: {
                      contains: input.search,
                      mode: "insensitive",
                    },
                  },
                },
              },
            },
            {
              subjectIntents: {
                some: {
                  subject: {
                    name: { contains: input.search, mode: "insensitive" },
                  },
                },
              },
            },
            {
              preferredContact: {
                contains: input.search,
                mode: "insensitive",
              },
            },
          ],
        }
      : {}),
  };
}

// Counts/legacy history stay readable without fabricating service evidence.
// Open the exact, authorized service source only when staff request its editor.
export async function getInterviewCompletionEvidence(
  db: DomainDb,
  applicationId: string,
) {
  return inTransaction(db, async (tx) => {
    await lockApplicationReview(tx, applicationId);
    const app = await tx.tutorApplication.findUnique({
      where: { id: applicationId },
      include: {
        interviewers: {
          include: { tutor: { select: { englishName: true } } },
        },
      },
    });
    if (!app) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Application not found.",
      });
    }
    const service = await interviewServiceContext(tx, app.id, app);
    const participants = await tx.tutor.findMany({
      where: { id: { in: service.eligibleTutorIds } },
      select: { id: true, englishName: true, status: true },
    });
    return {
      id: app.id,
      name: app.name,
      type: app.type,
      status: app.status,
      updatedAt: app.updatedAt,
      isInvalid: !!app.invalidatedAt,
      interviewAt: app.interviewAt,
      interviewCompletedAt: app.interviewCompletedAt,
      interviewDurationMin: app.interviewDurationMin,
      interviewers: app.interviewers.map((person) => ({
        tutorId: person.tutorId,
        isHead: person.isHead,
        attended: person.attended,
        tutor: { englishName: person.tutor.englishName },
      })),
      completionParticipants: service.eligibleTutorIds.map((tutorId) => {
        const tutor = participants.find((person) => person.id === tutorId);
        const englishName = tutor?.englishName.trim() ?? "";
        const credit = service.credits.find((row) => row.tutorId === tutorId);
        return {
          tutorId,
          tutor: {
            englishName: englishName.length > 0 ? englishName : tutorId,
            status: tutor?.status ?? null,
          },
          attended: service.attendedTutorIds.includes(tutorId),
          creditHours: credit?.amount ?? 0,
          currentPanel: app.interviewers.some(
            (person) => person.tutorId === tutorId,
          ),
        };
      }),
    };
  });
}

export async function listInterviewOptions(
  db: DomainDb,
  input: InterviewOptionsFilterInput & {
    page: number;
    sort:
      | "COMPLETED_DESC"
      | "COMPLETED_ASC"
      | "CREATED_DESC"
      | "CREATED_ASC"
      | "NAME_ASC"
      | "NAME_DESC";
  },
) {
  const pageSize = 20;
  const where = buildInterviewOptionsWhere(input);
  // Order the entire matching queue before pagination. Null completion dates
  // stay last in either direction, and IDs settle imported timestamp/name ties.
  const orderBy: Prisma.TutorApplicationOrderByWithRelationInput[] =
    input.sort === "COMPLETED_DESC" || input.sort === "COMPLETED_ASC"
      ? [
          {
            interviewCompletedAt: {
              sort: input.sort === "COMPLETED_DESC" ? "desc" : "asc",
              nulls: "last",
            },
          },
          { createdAt: "desc" },
          { id: "desc" },
        ]
      : input.sort === "NAME_ASC" || input.sort === "NAME_DESC"
        ? [
            { name: input.sort === "NAME_ASC" ? "asc" : "desc" },
            { createdAt: "desc" },
            { id: "desc" },
          ]
        : [
            { createdAt: input.sort === "CREATED_ASC" ? "asc" : "desc" },
            { id: "desc" },
          ];
  return inTransaction(
    db,
    async (tx) => {
      const [applications, total] = await Promise.all([
        tx.tutorApplication.findMany({
          where,
          // Imported/batched applications may share timestamps; offset pages need a total order.
          orderBy,
          take: pageSize,
          skip: input.page * pageSize,
          select: {
            id: true,
            name: true,
            type: true,
            updatedAt: true,
            decisionComment: true,
            promotedTutorId: true,
            status: true,
            invalidatedAt: true,
            interviewAt: true,
            subjectIntents: {
              select: { subject: { select: { name: true } } },
            },
            interviewCompletedAt: true,
            interviewDurationMin: true,
            interviewers: {
              select: {
                tutorId: true,
                attended: true,
                isHead: true,
                tutor: { select: { englishName: true } },
              },
            },
          },
        }),
        tx.tutorApplication.count({ where }),
      ]);
      const ids = applications.map((application) => application.id);
      // Only metadata is selected here: account credentials and invitation/code secrets
      // stay in their existing authorized management workflows.
      const [codes, linkedTutors, pendingReviews] = await Promise.all([
        tx.registrationCode.findMany({
          where: { applicationId: { in: ids }, kind: "TUTOR" },
          select: {
            id: true,
            code: true,
            attempts: true,
            applicationId: true,
            tutorId: true,
            usedAt: true,
            expiresAt: true,
            createdAt: true,
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        }),
        tx.tutor.findMany({
          where: {
            OR: [
              {
                id: {
                  in: applications.flatMap((a) =>
                    a.promotedTutorId ? [a.promotedTutorId] : [],
                  ),
                },
              },
              {
                registrationCodes: {
                  some: { applicationId: { in: ids }, kind: "TUTOR" },
                },
              },
            ],
          },
          select: {
            id: true,
            status: true,
            user: {
              select: {
                emailVerifiedAt: true,
                tutorAccessRevoked: true,
                suspendedAt: true,
                mergedIntoId: true,
                recoveryVoidedAt: true,
              },
            },
          },
        }),
        tx.approvalRequest.findMany({
          where: {
            state: "PENDING",
            operation: {
              in: ["tutor.decideInterview", "interviewManagement.complete"],
            },
            OR: ids.map((id) => ({
              payload: { path: ["json", "applicationId"], equals: id },
            })),
          },
          select: { operation: true, payload: true },
        }),
      ]);
      return {
        applications: {
          rows: applications.map(
            ({ invalidatedAt, promotedTutorId, ...application }) => {
              const pending = (operation: string) =>
                pendingReviews.some(
                  (review) =>
                    review.operation === operation &&
                    review.payload &&
                    typeof review.payload === "object" &&
                    !Array.isArray(review.payload) &&
                    review.payload.json &&
                    typeof review.payload.json === "object" &&
                    !Array.isArray(review.payload.json) &&
                    review.payload.json.applicationId === application.id,
                );
              const ownCodes = codes.filter(
                (code) => code.applicationId === application.id,
              );
              // A stale explicit link must not silently select another person.
              // Legacy codes recover identity only when all bindings agree.
              const codeTutorIds = new Set(
                ownCodes.flatMap((code) => (code.tutorId ? [code.tutorId] : [])),
              );
              const setupTutorId =
                promotedTutorId ??
                (codeTutorIds.size === 1 ? [...codeTutorIds][0] : null);
              const tutor = linkedTutors.find((row) => row.id === setupTutorId);
              const now = new Date();
              const activeCode = ownCodes.find(
                (code) =>
                  !code.usedAt &&
                  code.expiresAt > now &&
                  (code.attempts ?? 0) < MAX_CODE_ATTEMPTS &&
                  !!code.code?.trim(),
              );
              const usedCode = ownCodes.find((row) => !!row.usedAt);
              const allExpired =
                ownCodes.length > 0 &&
                ownCodes.every((row) => row.expiresAt <= now);
              const code = activeCode ?? usedCode ?? ownCodes[0];
              const registered =
                tutor?.status === "ACTIVE" &&
                tutor.user?.emailVerifiedAt &&
                !tutor.user.tutorAccessRevoked &&
                !tutor.user.suspendedAt &&
                !tutor.user.mergedIntoId &&
                !tutor.user.recoveryVoidedAt;
              const registration =
                application.type !== "INITIAL"
                  ? { state: "qualification" as const, href: null }
                  : invalidatedAt ||
                      application.status === "RECALLED" ||
                      application.status === "REJECTED"
                    ? { state: "notEligible" as const, href: null }
                    : application.status !== "ACCEPTED"
                      ? { state: "pendingDecision" as const, href: null }
                      : registered
                        ? {
                            state: "setupAvailable" as const,
                            href: tutorDirectoryHref(tutor.id),
                          }
                        : activeCode
                          ? {
                              state: "codeActive" as const,
                              href: `/admin/registration-codes#registration-code-${activeCode.id}`,
                            }
                          : usedCode
                            ? {
                                state: "codeUsed" as const,
                                href: tutor
                                  ? tutorDirectoryHref(tutor.id)
                                  : `/admin/registration-codes#registration-code-${usedCode.id}`,
                              }
                            : allExpired && code
                              ? {
                                  state: "codeExpired" as const,
                                  href: tutor
                                    ? tutorDirectoryHref(tutor.id)
                                    : `/admin/registration-codes#registration-code-${code.id}`,
                                }
                              : {
                                  state: "followUp" as const,
                                  href: tutor
                                    ? tutorDirectoryHref(tutor.id)
                                    : null,
                                };
              return {
                ...application,
                isInvalid: !!invalidatedAt,
                registration,
                // An old proposal remains review history after a direct decision;
                // it cannot make the committed outcome look pending again.
                pendingDecision:
                  ["PENDING", "INTERVIEW"].includes(application.status) &&
                  pending("tutor.decideInterview"),
                pendingCompletion: pending("interviewManagement.complete"),
              };
            },
          ),
          total,
          pageSize,
        },
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function setTutorQualification(
  db: DomainDb,
  actor: { id: string; name?: string | null },
  input: {
    tutorId: string;
    subjectId: string;
    qualified: boolean;
    reason?: string;
  },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`;
    const liveActor = await tx.user.findUnique({
      where: { id: actor.id },
      select: {
        name: true,
        username: true,
        role: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (
      !liveActor ||
      liveActor.suspendedAt ||
      liveActor.mergedIntoId ||
      liveActor.recoveryVoidedAt ||
      !["HEAD", "ADMIN"].includes(liveActor.role)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Administrator access required.",
      });
    }
    await lockCatalogue(tx);
    const tutor = await tx.tutor.findUnique({
      where: { id: input.tutorId },
      select: { id: true },
    });
    if (!tutor) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutor not found.",
      });
    }
    const subject = await tx.subject.findUnique({
      where: { id: input.subjectId },
      select: { id: true },
    });
    if (!subject) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Subject not found.",
      });
    }
    if (input.qualified)
      await approveQualification(tx, input.tutorId, input.subjectId, actor.id);
    else
      await tx.tutorQualification.deleteMany({
        where: { tutorId: input.tutorId, subjectId: input.subjectId },
      });
    const actorName =
      liveActor.name !== undefined || liveActor.username !== undefined
        ? (liveActor.name ?? liveActor.username ?? null)
        : (actor.name ?? null);
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userName: actorName,
        operation: "interviewManagement.qualify",
        entity: "TutorQualification",
        entityId: input.tutorId,
        action: `${input.qualified ? "Confirmed" : "Removed"} subject qualification: ${input.subjectId}`,
        details: {
          subjectId: input.subjectId,
          qualified: input.qualified,
          ...(input.reason ? { reason: input.reason } : {}),
        },
      },
    });
    return { ok: true };
  });
}

export async function completeInterviewService(
  db: DomainDb,
  actor: { id: string; name?: string | null; role: string },
  input: z.infer<typeof interviewCompletionInput>,
) {
  return inTransaction(db, async (tx) => {
    await assertFeatureEnabled(tx, "INTERVIEWS");
    await assertFeatureEnabled(tx, "SERVICE_HOURS");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`;
    const liveActor = await tx.user.findUnique({
      where: { id: actor.id },
      select: {
        name: true,
        username: true,
        role: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (
      !liveActor ||
      liveActor.suspendedAt ||
      liveActor.mergedIntoId ||
      liveActor.recoveryVoidedAt ||
      !["HEAD", "ADMIN", "COORDINATOR"].includes(liveActor.role) ||
      liveActor.role !== actor.role
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "Your current management authority changed. Reload before correcting interview service.",
      });
    await lockCatalogue(tx);
    await lockApplicationReview(tx, input.applicationId);
    const actorName =
      liveActor.name !== undefined || liveActor.username !== undefined
        ? (liveActor.name ?? liveActor.username ?? null)
        : (actor.name ?? null);
    if (input.completedAt > new Date())
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Record completion only after the interview.",
      });
    const before = await tx.tutorApplication.findUnique({
      where: { id: input.applicationId },
      include: { interviewers: true },
    });
    if (!before) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Application not found.",
      });
    }
    assertRequestProcessable(before);
    if (before.status === "RECALLED")
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "A recalled request cannot receive interview completion or credit.",
      });
    const chair = before.interviewers.find((p) => p.isHead);
    // Correcting recorded service must not require replacing its historical
    // panel (which would also erase votes and reverse accepted admission).
    // Only this completed-evidence path relaxes today's chair-role rule.
    await validatePanel(
      tx,
      input.applicationId,
      before.interviewers.map((p) => p.tutorId),
      chair?.tutorId ?? "",
      {
        chairEligibility: before.interviewCompletedAt ? "recorded" : "current",
      },
    );
    const service = await interviewServiceContext(
      tx,
      input.applicationId,
      before,
    );
    if (
      new Set(input.attendedTutorIds).size !== input.attendedTutorIds.length ||
      input.attendedTutorIds.some((id) => !service.eligibleTutorIds.includes(id))
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: service.eligibleTutorIds.some(
          (id) => !before.interviewers.some((person) => person.tutorId === id),
        )
          ? "Attendance must name evidenced interview participants only."
          : "Attendance must name assigned panelists only.",
      });
    const credits = service.credits;
    // The same source-aware policy runs before proposal admission. Recheck
    // under the retained source locks before granting a receipt or writing.
    if (reviewInterviewCompletion(before, service, input) === "EXACT_RECEIPT")
      return { ok: true };
    if (!["HEAD", "ADMIN"].includes(liveActor.role)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only Admin or Head may record or modify interview hours.",
      });
    }
    // The same source-owned write is used by immediate chair approval.
    await writeInterviewCompletion(
      tx,
      input.applicationId,
      before,
      input,
      credits,
    );
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userName: actorName,
        operation: "interviewManagement.complete",
        entity: "TutorApplication",
        entityId: input.applicationId,
        action: `Recorded interview hours: ${input.reason}`,
        details: {
          before: {
            ...safeAuditSnapshot(before, "TutorApplication"),
            interviewerTutorIds: before.interviewers
              .map((p) => p.tutorId)
              .sort(),
          },
          after: {
            ...safeAuditSnapshot(input, "TutorApplication"),
            attendedTutorIds: [...input.attendedTutorIds].sort(),
            completedAt: input.completedAt.toISOString(),
            durationMin: input.durationMin,
          },
          reason: input.reason,
        },
      },
    });
    return { ok: true };
  });
}
