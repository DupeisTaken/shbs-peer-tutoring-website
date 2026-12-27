import { TRPCError } from "@trpc/server";
import { missingPhoneForStoredContact } from "~/lib/signup-contact-config";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { supersededPairingIds } from "~/server/participant-execution";
import { getSignupSettingsBundle } from "~/server/program/signup-fields";
import { assertRequestProcessable } from "~/server/request-invalidity";
import { ownedStudentIds } from "~/server/student-ownership";
import { expireStudentRequests } from "~/server/student-request-state";
import { resendSurveyResult } from "~/server/student-survey";
import { batchStudentScheduleRequestSources } from "~/server/student-workflow";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";

export async function readLegacyStudentParticipation(
  db: DomainDb,
  userId: string,
) {
  const [ids, account, term] = await Promise.all([
    ownedStudentIds(db, userId),
    db.user.findUnique({
      where: { id: userId },
      select: { studentId: true },
    }),
    db.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  if (!term || !ids.length) return [];
  const reviews = await db.studentRequestReview.findMany({
    where: {
      legacyTuteeId: { in: ids },
      legacyIntakeTermId: term.id,
      kind: "STUDENT_ABORT",
    },
    orderBy: { createdAt: "desc" },
  });
  const withdrawalTuteeIds = [
    ...new Set(
      reviews.flatMap((r) => (r.legacyTuteeId ? [r.legacyTuteeId] : [])),
    ),
  ];
  const [students, surveys] = await Promise.all([
    db.tutee.findMany({
      where: {
        id: { in: ids },
        OR: [
          ...(withdrawalTuteeIds.length
            ? [{ id: { in: withdrawalTuteeIds } }]
            : []),
          { intakeTermId: term.id },
          ...(account?.studentId
            ? [
                {
                  id: account.studentId,
                  intakeTermId: null,
                  status: { not: "INACTIVE" as const },
                },
              ]
            : []),
          { pairings: { some: { pairing: { termId: term.id } } } },
        ],
      },
      select: { id: true, englishName: true, status: true },
    }),
    db.studentSurvey.findMany({
      where: { tuteeId: { in: ids } },
      select: { tuteeId: true },
    }),
  ]);
  const surveyTuteeIds = new Set(
    surveys.flatMap((survey) => (survey.tuteeId ? [survey.tuteeId] : [])),
  );
  return students
    .filter((student) => !surveyTuteeIds.has(student.id))
    .map((student) => ({
      ...student,
      reviews: reviews
        .filter((review) => review.legacyTuteeId === student.id)
        .map((review) => ({
          id: review.id,
          state: review.state,
          createdAt: review.createdAt,
          resolvedAt: review.resolvedAt,
        })),
    }));
}

export async function readLegacyStudentReviews(db: DomainDb) {
  const term = await db.term.findFirst({
    where: { active: true },
    orderBy: { createdAt: "desc" },
  });
  if (!term) return [];
  const reviews = await db.studentRequestReview.findMany({
    where: { surveyId: null, legacyIntakeTermId: term.id },
    orderBy: { createdAt: "asc" },
  });
  const tutees = await db.tutee.findMany({
    where: { id: { in: reviews.map((r) => r.legacyTuteeId!) } },
    select: { id: true, englishName: true },
  });
  const pairings = await db.pairing.findMany({
    where: {
      id: { in: reviews.flatMap((r) => (r.pairingId ? [r.pairingId] : [])) },
    },
    select: {
      id: true,
      subject: true,
      tutor: { select: { englishName: true } },
    },
  });
  return reviews.map((r) => ({
    id: r.id,
    legacyTuteeId: r.legacyTuteeId,
    name: tutees.find((t) => t.id === r.legacyTuteeId)?.englishName ?? "—",
    kind: r.kind,
    reason: r.reason,
    state: r.state,
    createdAt: r.createdAt,
    resolvedAt: r.resolvedAt,
    pairingId: r.pairingId,
    assignment: pairings.find((p) => p.id === r.pairingId) ?? null,
  }));
}

export async function resendStudentSurveyLink(
  db: DomainDb,
  actorUserId: string,
  surveyId: string,
) {
  // Canonical lock order: program:period -> username-namespace -> User FOR SHARE
  // -> live staff verification before querying StudentSurvey; deliver post-commit.
  const { email } = await inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actorUserId} FOR SHARE`;
    const actor = await tx.user.findUnique({
      where: { id: actorUserId },
      select: {
        role: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (
      !actor ||
      !["HEAD", "ADMIN", "COORDINATOR"].includes(actor.role) ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt
    )
      throw new TRPCError({ code: "FORBIDDEN" });
    const row = await tx.studentSurvey.findUnique({
      where: { id: surveyId },
    });
    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Student request not found.",
      });
    }
    assertRequestProcessable(row);
    const term = await tx.term.findUnique({
      where: { id: row.intakeTermId },
    });
    if (
      row.state !== "OPEN" ||
      row.confirmedAt ||
      !term?.active ||
      (row.verificationDueAt && row.verificationDueAt <= new Date())
    )
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Only current unverified requests can receive a signup link.",
      });
    return { email: row.email };
  });
  return resendSurveyResult(db, email);
}

export async function readTutorStudentRoster(
  db: DomainDb,
  tutorId: string,
  canParticipate: boolean,
) {
  await expireStudentRequests(db);
  const assigned = await db.pairingTutee.findMany({
    where: {
      pairingId: { notIn: await supersededPairingIds(db) },
      pairing: { tutorId, term: { active: true } },
    },
    include: {
      pairing: { select: { termId: true } },
      tutee: {
        include: {
          user: { select: { email: true } },
          availabilities: { include: { slot: true } },
        },
      },
    },
  });
  const activeMembers = assigned
    .filter((member) => member.tutee.status !== "INACTIVE")
    .map((member) => ({
      pairingId: member.pairingId,
      tuteeId: member.tuteeId,
      termId: member.pairing.termId,
    }));
  const [requestSourcesByKey, legacyReviews, signupSettingsBundle, callerTutor] =
    await Promise.all([
      batchStudentScheduleRequestSources(db, tutorId, activeMembers),
      assigned.length
        ? db.studentRequestReview.findMany({
            where: {
              legacyTuteeId: { in: assigned.map((a) => a.tuteeId) },
              state: "PENDING",
            },
          })
        : Promise.resolve([]),
      getSignupSettingsBundle(db),
      db.tutor.findUnique({
        where: { id: tutorId },
        select: { status: true },
      }),
    ]);
  const activeTutor = callerTutor?.status === "ACTIVE" && canParticipate;
  return assigned.map((a) => {
    const activeMember = a.tutee.status !== "INACTIVE";
    const canViewContact = activeTutor && activeMember;
    const sources = activeMember
      ? (requestSourcesByKey.get(`${a.pairingId}:${a.tuteeId}`)?.sources ?? [])
      : [];
    const unverified = sources.filter((source) => !source.verified);
    const deadlines = unverified
      .flatMap((source) =>
        source.verificationDueAt ? [source.verificationDueAt] : [],
      )
      .sort((left, right) => +left - +right);
    const edits = sources
      .flatMap((source) => (source.editedAt ? [source.editedAt] : []))
      .sort((left, right) => +right - +left);
    const trimmedUserEmail = a.tutee.user?.email?.trim();
    const trimmedTuteeEmail = a.tutee.email?.trim();
    const resolvedEmail =
      trimmedUserEmail && trimmedUserEmail.length > 0
        ? trimmedUserEmail
        : trimmedTuteeEmail && trimmedTuteeEmail.length > 0
          ? trimmedTuteeEmail
          : null;
    const email = canViewContact ? resolvedEmail : null;
    const phone =
      canViewContact && a.tutee.phone?.trim() ? a.tutee.phone.trim() : null;
    const contact =
      canViewContact && a.tutee.preferredContact?.trim()
        ? a.tutee.preferredContact.trim()
        : null;
    const contactMissingPhone = canViewContact
      ? missingPhoneForStoredContact(
          contact,
          phone,
          signupSettingsBundle.contactConfig,
        )
      : false;
    return {
      tuteeId: a.tuteeId,
      pairingId: a.pairingId,
      managed: sources.length > 0,
      editedAt: edits[0] ?? null,
      verified: !unverified.length,
      verificationDueAt: deadlines[0] ?? null,
      email,
      phone,
      contact,
      contactMissingPhone,
      slots: canViewContact ? a.tutee.availabilities.map((x) => x.slot) : [],
      // A pending review for one request cannot block selecting another source.
      pending: sources.length
        ? sources.every((source) => source.pending)
        : legacyReviews.some(
            (review) =>
              review.legacyTuteeId === a.tuteeId &&
              review.pairingId === a.pairingId,
          ),
    };
  });
}
