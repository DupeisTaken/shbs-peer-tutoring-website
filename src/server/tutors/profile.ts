import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { announcementVisibility } from "~/lib/announcement-recipients";
import { notificationInAppEvent } from "~/lib/notification-details";
import { semesterQuarters } from "~/lib/period";
import { optionalPersonNameFields } from "~/lib/person-name";
import { cleanServiceHoursSum } from "~/lib/service-hours";
import { consolidateSessionBlocks } from "~/lib/session-blocks";
import { requireAcademicConfirmation } from "~/server/academics";
import { accountHistoryIds } from "~/server/account-history";
import {
  lockAccountProfile,
  updateAccountProfile,
} from "~/server/account-profile";
import {
  changeSelfPassword,
  requestSelfPasswordChangeCode,
  type changePasswordInput,
  type requestPasswordChangeCodeInput,
} from "~/server/auth/password-change";
import { lockUsernameNamespace } from "~/server/auth/username";
import { recallMembership, requestMembership } from "~/server/membership";
import { notifyAdmins } from "~/server/notifications/create";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import {
  getActivePeriodOrNull,
  getActiveSemesterPatrolScope,
} from "~/server/period";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { getProgramTimingSettings } from "~/server/program/timing-settings";
import { requireSchoolParticipation } from "~/server/school-departure";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";

export const monthInput = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
  .optional();

export const mySessionsInput = z.object({ month: monthInput }).optional();

export const updateProfileInput = z.object({
  ...optionalPersonNameFields,
  expectedProfileVersion: z.number().int().nonnegative().optional(),
  alternativeNames: z.string().trim().max(200).nullable().optional(),
  email: z.string().email().optional(),
  gradeLevel: z.number().int().min(6).max(12).nullable().optional(),
});

export const acknowledgeAnnouncementInput = z.object({
  announcementId: z.string().min(1),
});

export const statusRequestReasonInput = z.object({
  reason: z.string().trim().max(1000).optional(),
});

export const recallStatusRequestInput = z.object({
  requestId: z.string().cuid("Select a valid request."),
});

export const activateAccountInput = z.object({
  available: z.boolean(),
});

/** Re-verify live active-tutor participation after acquiring Tier 3–4 account locks. */
export async function assertLiveActiveTutor(
  tx: Parameters<typeof requirePolicy>[0],
  userId: string,
  tutorId: string,
): Promise<string> {
  const account = await tx.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      tutorId: true,
      tutorAccessRevoked: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      schoolDeparture: { select: { reason: true } },
      tutor: { select: { status: true } },
    },
  });
  if (
    !account ||
    account.role === "VIEWER" ||
    account.tutorId !== tutorId ||
    account.tutorAccessRevoked ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt ||
    account.schoolDeparture?.reason ||
    account.tutor?.status !== "ACTIVE"
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This action requires an active tutor account.",
    });
  }
  return account.tutorId;
}

/** The signed-in tutor's current-semester crew patrol tally (separate from tutoring hours). Zero if not crew. */
export async function myCrew(db: DomainDb, userId: string) {
  const [caller, scope] = await Promise.all([
    db.user.findUnique({
      where: { id: userId },
      select: { crewStatus: true },
    }),
    getActiveSemesterPatrolScope(db),
  ]);
  if (!caller?.crewStatus) return { isCrew: false, patrols: 0, hours: 0 };
  if (!scope) return { isCrew: true, patrols: 0, hours: 0 };
  const agg = await db.patrol.aggregate({
    where: {
      crewUserId: {
        in: await accountHistoryIds(db, userId),
      },
      termId: { in: scope.termIds },
    },
    _sum: { hours: true },
    _count: { _all: true },
  });
  return {
    isCrew: true,
    patrols: agg._count._all,
    hours: agg._sum.hours ?? 0,
  };
}

/** The signed-in tutor's attendance submissions (optionally filtered by month). */
export async function mySessions(
  db: DomainDb,
  tutorId: string,
  input?: z.infer<typeof mySessionsInput>,
) {
  const rows = await db.session.findMany({
    where: {
      tutorId,
      ...(input?.month ? { month: input.month } : {}),
    },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "asc" }],
    include: {
      pairing: { select: { subject: true } },
      tutees: { include: { tutee: { select: { englishName: true } } } },
    },
  });
  return consolidateSessionBlocks(rows);
}

/**
 * Live service-hour total for the signed-in tutor, scoped to the **current semester** (hours
 * accumulate across the semester's two quarters and reset when a new semester begins):
 *   SUM(shCount) - PUNISHMENT adjustments + EXTRA adjustments.
 */
export async function myMonthlyTotal(db: DomainDb, tutorId: string) {
  const active = await getActivePeriodOrNull(db);
  if (!active) {
    return {
      periodLabel: null,
      schoolYear: null,
      semester: null,
      earned: 0,
      punishments: 0,
      extras: 0,
      total: 0,
    };
  }
  const where = {
    tutorId,
    schoolYear: active.schoolYear,
    quarter: { in: semesterQuarters(active.semester) },
  };

  const [sessionAgg, adjustments] = await Promise.all([
    db.session.aggregate({ where, _sum: { shCount: true } }),
    db.serviceHourAdjustment.findMany({
      where,
      select: { type: true, amount: true },
    }),
  ]);

  const earned = cleanServiceHoursSum(sessionAgg._sum.shCount ?? 0);
  const punishments = cleanServiceHoursSum(
    adjustments
      .filter((a) => a.type === "PUNISHMENT")
      .reduce((sum, a) => sum + a.amount, 0),
  );
  const extras = cleanServiceHoursSum(
    adjustments
      .filter((a) => a.type === "EXTRA")
      .reduce((sum, a) => sum + a.amount, 0),
  );

  return {
    periodLabel: `${active.schoolYear} ${active.semester}`,
    schoolYear: active.schoolYear,
    semester: active.semester,
    earned,
    punishments,
    extras,
    total: cleanServiceHoursSum(earned - punishments + extras),
  };
}

/** The signed-in tutor's own domain record (used to gate the read-only inactive state). */
export async function me(db: DomainDb, tutorId: string) {
  const [tutor, timing] = await Promise.all([
    db.tutor.findUniqueOrThrow({
      where: { id: tutorId },
      select: {
        id: true,
        englishName: true,
        status: true,
        email: true,
        gradeLevel: true,
      },
    }),
    getProgramTimingSettings(db),
  ]);
  return {
    ...tutor,
    optOutCooldownDays: timing.optOutCooldownDays,
  };
}

/** The signed-in tutor's editable profile (+ read-only name/username/grade). */
export async function myProfile(db: DomainDb, userId: string, tutorId: string) {
  const [tutor, user] = await Promise.all([
    db.tutor.findUniqueOrThrow({
      where: { id: tutorId },
      select: {
        englishName: true,
        username: true,
        alternativeNames: true,
        firstName: true,
        lastName: true,
        preferredName: true,
        legacyName: true,
        gradeLevel: true,
      },
    }),
    db.user.findUniqueOrThrow({
      where: { id: userId },
      select: { email: true, profileVersion: true },
    }),
  ]);
  return { ...tutor, email: user.email, profileVersion: user.profileVersion };
}

/**
 * Update the tutor's own alternative name(s), contact email, and self-reported grade.
 * Grade is self-reported (handles retained grades); the class-of year is derived from it and
 * is NOT directly editable. Tutors can't change their own status here — that's the opt-out flow.
 */
export async function updateProfile(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof updateProfileInput>,
  departed = false,
) {
  if (departed) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "School departure is confirmed. Ask Head to review your return before participating.",
    });
  }
  if (input.email) {
    const email = input.email.trim().toLowerCase();
    // Never query other users' emails here: email changes belong to the verified account
    // email flow, and probing other rows would create an unthrottled enumeration oracle.
    const current = await db.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    if (!current) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This action requires a tutor account.",
      });
    }
    if (email !== current.email.trim().toLowerCase())
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Verify the new email using account email settings before changing it.",
      });
  }
  const tutorData: {
    alternativeNames?: string | null;
    gradeLevel?: number | null;
  } = {};
  if (input.alternativeNames !== undefined) {
    tutorData.alternativeNames = input.alternativeNames?.trim()
      ? input.alternativeNames.trim()
      : null;
  }
  if (input.gradeLevel !== undefined) {
    const current = await db.tutor.findUnique({
      where: { id: tutorId },
      select: { gradeLevel: true },
    });
    if (!current) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutor profile not found.",
      });
    }
    if (input.gradeLevel !== current.gradeLevel)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
      });
  }
  if (
    Object.keys(tutorData).length > 0 ||
    input.firstName !== undefined ||
    input.lastName !== undefined ||
    input.preferredName !== undefined
  ) {
    await inTransaction(db, async (tx) => {
      await lockAccountProfile(tx, userId);
      // Re-verify live DB authority and confirmed SchoolDeparture under lock to prevent
      // cross-user post-transfer, post-revocation, and post-departure TOCTOU writes.
      const liveUser = await tx.user.findUnique({
        where: { id: userId },
        select: {
          role: true,
          tutorId: true,
          tutorAccessRevoked: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
      if (
        !liveUser ||
        liveUser.mergedIntoId ||
        liveUser.recoveryVoidedAt ||
        liveUser.suspendedAt ||
        liveUser.role === "VIEWER" ||
        liveUser.tutorAccessRevoked ||
        liveUser.tutorId !== tutorId
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This action requires a tutor account.",
        });
      }
      const departure = await tx.schoolDeparture.findUnique({
        where: { userId },
        select: { reason: true },
      });
      if (departure?.reason) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "School departure is confirmed. Ask Head to review your return before participating.",
        });
      }
      if (Object.keys(tutorData).length > 0) {
        await tx.tutor.update({
          where: { id: tutorId },
          data: tutorData,
        });
      }
      await updateAccountProfile(
        tx,
        userId,
        {
          firstName: input.firstName,
          lastName: input.lastName,
          preferredName: input.preferredName,
          expectedProfileVersion: input.expectedProfileVersion,
          alternativeNames: input.alternativeNames,
        },
        { skipLock: true },
      );
    });
  }
  return { ok: true };
}

/**
 * Step 1 of a password change: verify the current password, then email a one-time verification
 * code (step-up 2FA). Returns the masked address. The code is required in `changePassword`.
 */
export function requestPasswordChangeCode(
  db: DomainDb,
  userId: string,
  input: z.infer<typeof requestPasswordChangeCodeInput>,
) {
  return requestSelfPasswordChangeCode(db, userId, input);
}

/**
 * Step 2: change the tutor's own password. Requires the current password AND the emailed
 * verification code (issued by `requestPasswordChangeCode`). The code is single-use + expiring.
 */
export function changePassword(
  db: DomainDb,
  userId: string,
  input: z.infer<typeof changePasswordInput>,
) {
  return changeSelfPassword(db, userId, input);
}

/** Active announcements, newest first, each flagged with whether the caller acked it. */
export async function myAnnouncements(
  db: DomainDb,
  userId: string,
  tutorId: string,
  canParticipate: boolean,
) {
  if (!canParticipate) return [];
  const callerTutor = await db.tutor.findUnique({
    where: { id: tutorId },
    select: { status: true },
  });
  if (callerTutor?.status !== "ACTIVE") return [];
  const announcements = await db.announcement.findMany({
    where: { active: true, ...announcementVisibility(tutorId) },
    orderBy: [{ pinned: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      title: true,
      body: true,
      pinned: true,
      createdAt: true,
      acks: {
        where: { userId },
        select: { userId: true },
      },
    },
  });
  return announcements.map(({ acks, ...a }) => ({
    ...a,
    acked: acks.length > 0,
  }));
}

/** Mark an announcement acknowledged for the signed-in user (idempotent). */
export function acknowledgeAnnouncement(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof acknowledgeAnnouncementInput>,
) {
  return inTransaction(db, async (tx) => {
    // Canonical lock order: username-namespace -> User FOR SHARE
    // -> policy:tutor-policy -> announcements.
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    const liveTutorId = await assertLiveActiveTutor(tx, userId, tutorId);
    await lockPolicy(tx, "tutor-policy");
    await requirePolicy(tx, userId, "tutor-policy");
    await lockEntity(tx, "announcements");
    const visible = await tx.announcement.findFirst({
      where: {
        id: input.announcementId,
        active: true,
        ...announcementVisibility(liveTutorId),
      },
      select: { id: true },
    });
    if (!visible)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Announcement not found.",
      });
    await tx.announcementAck.upsert({
      where: {
        announcementId_userId: {
          announcementId: input.announcementId,
          userId,
        },
      },
      update: {},
      create: {
        announcementId: input.announcementId,
        userId,
      },
    });
    return { ok: true };
  });
}

/** The signed-in tutor's open (PENDING) lifecycle request, if any, plus eligibility timing. */
export async function myStatusRequest(db: DomainDb, tutorId: string) {
  const req = await db.tutorStatusRequest.findFirst({
    where: { tutorId, state: "PENDING" },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      kind: true,
      eligibleAt: true,
      reason: true,
      createdAt: true,
    },
  });
  if (!req) return null;
  return {
    ...req,
    cooldownActive:
      req.kind === "OPT_OUT" &&
      Boolean(req.eligibleAt && req.eligibleAt > new Date()),
  };
}

/**
 * Submit an opt-out request. Requires an ACTIVE tutor with no other open request. The configured
 * opt-out cooldown (`eligibleAt`) must pass before an admin can approve it; the tutor may recall it
 * meanwhile. The tutor stays ACTIVE until an admin approves.
 */
export function requestOptOut(
  db: DomainDb,
  tutorId: string,
  input: z.infer<typeof statusRequestReasonInput>,
  actorUserId?: string,
) {
  return requestMembership(
    db,
    { kind: "tutor", id: tutorId },
    "OPT_OUT",
    input.reason,
    actorUserId,
  );
}

/**
 * Request reentry to the program. Requires an OPTED_OUT tutor with no other open request.
 * No cooldown — an admin can approve immediately, flipping the tutor back to ACTIVE.
 */
export function requestReentry(
  db: DomainDb,
  tutorId: string,
  input: z.infer<typeof statusRequestReasonInput>,
  actorUserId?: string,
) {
  return requestMembership(
    db,
    { kind: "tutor", id: tutorId },
    "REENTRY",
    input.reason,
    actorUserId,
  );
}

/** Recall (cancel) the tutor's own open request while it is still PENDING. */
export function recallStatusRequest(
  db: DomainDb,
  tutorId: string,
  input: z.infer<typeof recallStatusRequestInput>,
  actorUserId?: string,
) {
  return recallMembership(
    db,
    { kind: "tutor", id: tutorId },
    input.requestId,
    actorUserId,
  );
}

/**
 * Start-of-term activation. After a semester refresh a continuing tutor is PENDING and must
 * choose: available (-> ACTIVE) or opt out (-> OPTED_OUT). Their choice syncs straight to the
 * admin views. Only valid while PENDING.
 */
export async function activateAccount(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof activateAccountInput>,
) {
  // Match rollover's period lock, then take the account lock before its tutor mirror.
  // Validation and transition see one academic report and one active school year.
  const status = await inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockAccountProfile(tx, userId);
    const account = await tx.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        tutorId: true,
        tutorAccessRevoked: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (
      !account ||
      account.role === "VIEWER" ||
      account.tutorId !== tutorId ||
      account.tutorAccessRevoked ||
      account.suspendedAt ||
      account.mergedIntoId ||
      account.recoveryVoidedAt
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This action requires a tutor account.",
      });
    }
    if (input.available) await lockPolicy(tx, "tutor-policy");
    const tutor = await tx.tutor.findUnique({
      where: { id: tutorId },
      select: { status: true, englishName: true },
    });
    if (!tutor) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutor profile not found.",
      });
    }
    if (tutor.status !== "PENDING") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Your account isn't awaiting activation.",
      });
    }
    await requireSchoolParticipation(tx, userId);
    if (input.available) {
      await requireParticipantSourceParticipation(tx, "TUTOR", tutorId);
      await requirePolicy(tx, userId, "tutor-policy");
      await requireAcademicConfirmation(tx, userId);
    }
    const nextStatus = input.available
      ? ("ACTIVE" as const)
      : ("OPTED_OUT" as const);
    await tx.tutor.update({
      where: { id: tutorId },
      data: { status: nextStatus },
    });
    await notifyAdmins(
      {
        title: input.available ? "Tutor reactivated" : "Tutor opted out",
        ...notificationInAppEvent(
          input.available ? "tutor_reactivated" : "tutor_opted_out",
          undefined,
          {
            en: `${tutor.englishName} ${input.available ? "is active" : "opted out"} for this term.`,
            zh: `${tutor.englishName} 已${input.available ? "确认本周期参与" : "退出本周期"}。`,
          },
        ),
        body: `${tutor.englishName} ${input.available ? "is available" : "opted out"} this term.`,
        link: "/admin/tutors",
      },
      undefined,
      tx,
    );
    return nextStatus;
  });
  return { ok: true, status };
}
