import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { inTransaction, lockEntity, type DomainDb } from "./transactions";
import { lockAccountProfile } from "./account-profile";
import { lockUsernameNamespace } from "./auth/username";
import { verifyPasswordConfirmationAsync } from "./auth/password-confirmation";
import { recordAudit } from "./audit/log";
import { schedulingNoticeRetentionMessage } from "./session-planning/deletion-guards";
import { liveUnconfirmedSurveyWhere } from "./live-unconfirmed-survey";

export const deleteAccountInput = z.object({
  userId: z.string().cuid(),
  fingerprint: z.string().length(64),
  confirmPassword: z.string().min(1).max(1024),
  reason: z.string().trim().min(1).max(1000).optional(),
});

const blockerMessages = {
  self: "You cannot delete your own account.",
  head: "Transfer leadership before deleting the head account.",
  recoveryVoided:
    "Recovery-voided account records must be retained to preserve historical evidence and audit trails.",
  combined:
    "Combined account history must be retained. Update the surviving account's memberships instead.",
  tutorHistory:
    "Retained tutor history must be preserved. Review historical ownership before deleting this account.",
  studentHistory:
    "Retained tutee ownership must be preserved. Review historical ownership before deletion, or use Combine Accounts instead to retire a duplicate while retaining access.",
  intake:
    "Complete or withdraw the account's unconfirmed tutee intake before deleting its login.",
  schedulingHistory: schedulingNoticeRetentionMessage,
} as const;

/** Signup is not an eligibility gate. This projection describes existing cascade/detach
 * behavior, without exposing credentials or guessing ownership from contact details. */
export async function previewDeleteAccount(
  db: DomainDb,
  actorId: string,
  userId: string,
) {
  const user = await db.user.findUnique({
    where: { id: userId },
    include: { emails: { orderBy: { email: "asc" } } },
  });
  if (!user)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "An account no longer exists.",
    });
  const now = new Date();
  const [person, activeTerm] = await Promise.all([
    user.personId
      ? db.person.findUnique({
          where: { id: user.personId },
          select: {
            id: true,
            revision: true,
            resolutionState: true,
            _count: {
              select: { users: true, tutors: true, tutees: true, receipts: true },
            },
          },
        })
      : Promise.resolve(null),
    db.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    }),
  ]);
  const intakeEmails = [
    ...new Set(
      [user.email, ...user.emails.map((address) => address.email)].filter(
        (address): address is string => Boolean(address),
      ),
    ),
  ];
  const [
    combined,
    tutors,
    students,
    notifications,
    emails,
    credentials,
    deliveries,
    crewRequests,
    appeals,
    acknowledgements,
    academicProfiles,
    academics,
    currentDepartures,
    departures,
    patrols,
    observations,
    creditWindows,
    messages,
    policies,
    audits,
    approvals,
    studentRequests,
    quarterBlocks,
    intake,
    sessionNotices,
    sessionExcuses,
  ] = await Promise.all([
    db.user.count({ where: { mergedIntoId: userId } }),
    db.tutorProfileOwnership.findMany({
      where: { userId },
      select: { tutorId: true },
      orderBy: { tutorId: "asc" },
    }),
    db.studentProfileOwnership.findMany({
      where: { userId },
      select: { tuteeId: true },
      orderBy: { tuteeId: "asc" },
    }),
    db.notification.count({ where: { userId } }),
    db.accountEmail.count({ where: { userId } }),
    Promise.all([
      db.passwordResetToken.count({ where: { userId } }),
      db.emailVerificationCode.count({ where: { userId } }),
      db.studentActionConfirmation.count({ where: { userId } }),
      db.sessionCalendarToken.count({ where: { userId } }),
    ]).then((values) => values.reduce((sum, value) => sum + value, 0)),
    db.emailDelivery.count({ where: { userId } }),
    db.crewStatusRequest.count({ where: { userId } }),
    db.accountAppeal.count({ where: { userId } }),
    db.announcementAck.count({ where: { userId } }),
    db.academicProfile.count({ where: { userId } }),
    db.academicConfirmation.count({ where: { userId } }),
    db.schoolDeparture.count({ where: { userId } }),
    db.schoolDepartureEvent.count({ where: { userId } }),
    db.patrol.count({ where: { crewUserId: userId } }),
    db.patrolObservation.count({ where: { patrol: { crewUserId: userId } } }),
    db.patrolCreditWindow.count({ where: { crewUserId: userId } }),
    db.directMessage.count({
      where: { OR: [{ senderId: userId }, { recipientId: userId }] },
    }),
    db.policyAcceptance.count({ where: { userId } }),
    db.auditLog.count({ where: { userId } }),
    db.approvalRequest.count({
      where: { OR: [{ requesterId: userId }, { reviewerId: userId }] },
    }),
    db.studentRequestReview.count({ where: { requestedByUserId: userId } }),
    db.studentQuarterBlock.count({ where: { userId } }),
    // This is the existing email-bound intake dependency, not historical ownership.
    // Ended-term and overdue unconfirmed surveys are no longer confirmable.
    activeTerm && intakeEmails.length
      ? db.studentSurvey.count({
          where: liveUnconfirmedSurveyWhere(activeTerm.id, now, {
            email: { in: intakeEmails },
          }),
        })
      : Promise.resolve(0),
    db.sessionNotice.count({ where: { recipientUserId: userId } }),
    db.sessionTuteeExcuse.count({
      where: { OR: [{ submittedById: userId }, { reviewedById: userId }] },
    }),
  ]);
  const blockers: (keyof typeof blockerMessages)[] = [];
  if (userId === actorId) blockers.push("self");
  if (user.role === "HEAD") blockers.push("head");
  if (user.recoveryVoidedAt) blockers.push("recoveryVoided");
  if (
    user.mergedIntoId ||
    combined ||
    (person &&
      (person.resolutionState === "REVIEW_REQUIRED" ||
        person._count.receipts > 0 ||
        person._count.users > 1 ||
        person._count.tutors > (user.tutorId ? 1 : 0) ||
        person._count.tutees > (user.studentId ? 1 : 0)))
  )
    blockers.push("combined");
  if (tutors.length) blockers.push("tutorHistory");
  // Student ownership deliberately has scalar IDs, so an ordinary User delete
  // cannot rely on a foreign key to prevent an inaccessible retained archive.
  if (students.length) blockers.push("studentHistory");
  if (intake) blockers.push("intake");
  if (sessionNotices || sessionExcuses) blockers.push("schedulingHistory");
  const removed = {
    emails,
    credentials,
    notifications,
    crewRequests,
    appeals,
    acknowledgements,
    academicProfiles,
    academics,
    currentDepartures,
    departures,
    patrols,
    observations,
    creditWindows,
  };
  const retained = {
    tutors: new Set([
      ...tutors.map((owner) => owner.tutorId),
      ...(user.tutorId ? [user.tutorId] : []),
    ]).size,
    students: new Set([
      ...students.map((owner) => owner.tuteeId),
      ...(user.studentId ? [user.studentId] : []),
    ]).size,
    messages,
    deliveries,
    policies,
    audits,
    approvals,
    studentRequests,
    quarterBlocks,
    sessionNotices,
    sessionExcuses,
  };
  // Bind account/credentials and every displayed consequence. Namespace/table fences
  // keep writers from adding a signup or changing these counts after validation.
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        user,
        person,
        tutors,
        students,
        removed,
        retained,
        blockers,
      }),
    )
    .digest("hex");
  return {
    target: {
      id: user.id,
      name: user.name,
      email: user.email,
      username: user.username,
      role: user.role,
      tutorId: user.tutorId,
      studentId: user.studentId,
    },
    fingerprint,
    blockers,
    removed,
    retained,
  };
}

/** Period → namespace → leadership → sorted account advisory locks → table fences → User
 * rows matches signup/profile writers and combine. Audit and deletion share the
 * caller's existing transaction, or one owned here when invoked independently. */
export async function deleteAccount(
  db: DomainDb,
  actorId: string,
  input: z.infer<typeof deleteAccountInput>,
  options?: {
    crewOnly?: boolean;
    operation?: "admin.deleteUser" | "admin.deleteCrewMember";
  },
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "program:leadership");
    const accountIds = [...new Set([actorId, input.userId])].sort();
    for (const id of accountIds) await lockEntity(tx, `account-profile:${id}`);
    // Take fences before row locks, avoiding a row/table upgrade inversion. Counted
    // scalar evidence lacks FK guards; the same fence protects concurrent additions.
    // AuditLog locking is delegated to the SECURITY DEFINER helper so a least-privilege
    // runtime DB role does not need table-level AuditLog UPDATE/DELETE privileges.
    await tx.$executeRaw`LOCK TABLE "User", "Tutor", "Tutee", "AccountEmail", "StudentProfileOwnership", "TutorProfileOwnership", "AcademicProfile", "AcademicConfirmation", "SchoolDeparture", "SchoolDepartureEvent", "Patrol", "PatrolObservation", "PatrolCreditWindow", "EmailVerificationCode", "PasswordResetToken", "StudentActionConfirmation", "Notification", "EmailDelivery", "SessionNotice", "SessionTuteeExcuse", "SessionCalendarToken", "CrewStatusRequest", "AccountAppeal", "AnnouncementAck", "PolicyAcceptance", "DirectMessage", "ApprovalRequest", "StudentRequestReview", "StudentQuarterBlock", "StudentSurvey", "Term" IN SHARE ROW EXCLUSIVE MODE`;
    await tx.$executeRaw`SELECT lock_audit_log_for_account_deletion()`;
    for (const id of accountIds) await lockAccountProfile(tx, id);
    const actor = await tx.user.findUnique({
      where: { id: actorId },
      omit: { passwordHash: false },
    });
    if (
      !actor ||
      !["ADMIN", "HEAD"].includes(actor.role) ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only a current active Admin or Head can delete accounts.",
      });
    if (
      !(await verifyPasswordConfirmationAsync(
        actorId,
        input.confirmPassword,
        actor.passwordHash,
      ))
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Password is incorrect.",
      });
    const preview = await previewDeleteAccount(tx, actorId, input.userId);
    if (preview.blockers.length) {
      const first = preview.blockers[0]!;
      throw new TRPCError({
        code:
          first === "self"
            ? "BAD_REQUEST"
            : first === "head"
              ? "FORBIDDEN"
              : "CONFLICT",
        message: preview.blockers.map((key) => blockerMessages[key]).join(" "),
      });
    }
    if (options?.crewOnly && preview.target.role !== "CREW") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Only crew-only logins can be deleted here. Use Users & Roles for other accounts.",
      });
    }
    if (input.fingerprint !== preview.fingerprint)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Account details or dependencies changed. Review deletion again before confirming.",
      });
    if (preview.target.tutorId)
      await tx.user.update({
        where: { id: input.userId },
        data: { tutorId: null },
      });
    await tx.studentActionConfirmation.deleteMany({
      where: { userId: input.userId },
    });
    // The preview has excluded reviewed groups. A lone account's presentation
    // identity must not turn ordinary deletion into a foreign-key failure.
    await tx.person.updateMany({
      where: { primaryUserId: input.userId },
      data: { primaryUserId: null },
    });
    // Settle unadmitted pending deliveries before detaching userId via ON DELETE SET NULL,
    // so deleted accounts do not leave lingering PENDING rows when SMTP is disabled.
    await tx.emailDelivery.updateMany({
      where: {
        userId: input.userId,
        status: "PENDING",
        attemptStartedAt: null,
      },
      data: {
        status: "SKIPPED",
        completedAt: new Date(),
        leaseUntil: null,
      },
    });
    await tx.user.delete({ where: { id: input.userId } });
    await recordAudit(
      {
        userId: actorId,
        userName: actor.name ?? actor.username,
        entity: "User",
        entityId: input.userId,
        operation: options?.operation ?? "admin.deleteUser",
        role: actor.role,
        action: options?.crewOnly
          ? `Deleted crew account ${preview.target.name ?? preview.target.email}`
          : `Deleted account ${preview.target.name ?? preview.target.email}`,
        before: preview.target,
        after: null,
        reason: input.reason,
        effects: { removed: preview.removed, retained: preview.retained },
      },
      tx,
    );
    return { ok: true };
  });
}
