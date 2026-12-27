import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import type {
  AcademicStatus,
  CrewStatus,
  Role,
  TuteeStatus,
  TutorStatus,
} from "../../../generated/prisma";
import { academicSummary, type currentAcademicInput } from "~/lib/academics";
import { hasReadyCredentials } from "~/lib/account-readiness";
import {
  isManagementCode,
  type REGISTRATION_KINDS,
} from "~/lib/registration-kind";
import { isHistoricalTutee } from "~/lib/tutee-history";
import {
  accountAcademics,
  confirmCurrentAccountAcademics,
  legacyAcademic,
} from "~/server/academics";
import {
  groupDirectoryRows,
  type PreloadedDirectoryAccount,
  type TutorDirectorySource,
} from "~/server/account-directory";
import {
  accountHistoryIds,
  accountHistoryIdsBatch,
} from "~/server/account-history";
import { updateAccountProfile } from "~/server/account-profile";
import { lockAccountProfilesWithActors } from "~/server/account-profile-lock";
import { activeManagementActor } from "~/server/admin/management-helpers";
import { recordAudit } from "~/server/audit/log";
import { isLivePrismaClient } from "~/server/db-scope";
import {
  deliverRegistrationCodeEmail,
  issueRegistrationCode,
  MAX_CODE_ATTEMPTS,
} from "~/server/auth/registration";
import {
  ensureUserUsername,
  lockUsernameNamespace,
} from "~/server/auth/username";
import { approvalScope } from "~/server/db-scope";
import { assertCanMutateTargetUser } from "~/server/target-protection";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";

/**
 * Every registration code with its status. The plaintext code + issuer email are withheld from
 * the read-only VIEWER. `issuedByEmail` is the issuing admin/coordinator's email (resolved from
 * `issuedById`; null for system-issued codes, e.g. from an accepted application). Newest-first.
 */
export async function listRegistrationCodes(
  db: DomainDb,
  opts: { role: string; maskManagementData: boolean },
) {
  const now = new Date();
  // The code + issuer email are withheld from the read-only VIEWER.
  const canSee = !opts.maskManagementData;
  const codes = await db.registrationCode.findMany({
    where: ["HEAD", "ADMIN"].includes(opts.role)
      ? {}
      : { kind: { in: ["TUTOR", "CREW"] } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      code: true,
      kind: true,
      email: true,
      label: true,
      issuedById: true,
      issuedByName: true,
      tutorId: true,
      applicationId: true,
      crewApplicationId: true,
      attempts: true,
      expiresAt: true,
      usedAt: true,
      createdAt: true,
      tutor: { select: { englishName: true } },
    },
  });
  // Resolve the issuer's email (the admin/coordinator who issued the code)
  // and live source-application state so staff never share blocked codes.
  const issuerIds = [
    ...new Set(codes.map((c) => c.issuedById).filter(Boolean) as string[]),
  ];
  const tutorAppIds = [
    ...new Set(codes.map((c) => c.applicationId).filter(Boolean) as string[]),
  ];
  const crewAppIds = [
    ...new Set(
      codes.map((c) => c.crewApplicationId).filter(Boolean) as string[],
    ),
  ];
  const [issuers, tutorApps, crewApps] = await Promise.all([
    issuerIds.length
      ? db.user.findMany({
          where: { id: { in: issuerIds } },
          select: { id: true, email: true },
        })
      : [],
    tutorAppIds.length
      ? db.tutorApplication.findMany({
          where: { id: { in: tutorAppIds } },
          select: {
            id: true,
            status: true,
            invalidatedAt: true,
            interviewCompletedAt: true,
            decidedByTutorId: true,
            _count: { select: { interviewers: true } },
          },
        })
      : [],
    crewAppIds.length
      ? db.crewApplication.findMany({
          where: { id: { in: crewAppIds } },
          select: { id: true, status: true },
        })
      : [],
  ]);
  const issuerEmail = new Map(issuers.map((u) => [u.id, u.email]));
  const tutorAppById = new Map(tutorApps.map((app) => [app.id, app]));
  const crewAppById = new Map(crewApps.map((app) => [app.id, app]));
  return codes.map((c) => {
    const tutorApp = c.applicationId
      ? (tutorAppById.get(c.applicationId) ?? null)
      : null;
    const crewApp = c.crewApplicationId
      ? (crewAppById.get(c.crewApplicationId) ?? null)
      : null;
    const source: "interview" | "application" | "crewApplication" | "manual" =
      c.applicationId
        ? tutorApp &&
          (tutorApp.interviewCompletedAt ||
            tutorApp.decidedByTutorId ||
            tutorApp._count.interviewers > 0)
          ? "interview"
          : "application"
        : c.crewApplicationId
          ? "crewApplication"
          : "manual";
    let status: "active" | "used" | "expired" | "unavailable" = "active";
    let statusReason:
      | "attemptsExhausted"
      | "applicationInvalid"
      | "applicationInactive"
      | "codeMissing"
      | null = null;
    if (c.usedAt) {
      status = "used";
    } else if (c.expiresAt <= now) {
      status = "expired";
    } else if (!c.code?.trim()) {
      status = "unavailable";
      statusReason = "codeMissing";
    } else if ((c.attempts ?? 0) >= MAX_CODE_ATTEMPTS) {
      status = "unavailable";
      statusReason = "attemptsExhausted";
    } else if (c.applicationId) {
      if (tutorApp?.status !== "ACCEPTED") {
        status = "unavailable";
        statusReason = "applicationInactive";
      } else if (tutorApp.invalidatedAt) {
        status = "unavailable";
        statusReason = "applicationInvalid";
      }
    } else if (c.crewApplicationId) {
      if (crewApp?.status !== "ACCEPTED") {
        status = "unavailable";
        statusReason = "applicationInactive";
      }
    }
    return {
      id: c.id,
      code: canSee ? c.code : null,
      kind: c.kind,
      email: c.email,
      label: c.label,
      issuedByName: c.issuedByName,
      issuedByEmail:
        canSee && c.issuedById
          ? (issuerEmail.get(c.issuedById) ?? null)
          : null,
      tutorName: c.tutor?.englishName ?? null,
      fromApplication: !!c.applicationId,
      source,
      applicationId: canSee && tutorApp ? tutorApp.id : null,
      createdAt: c.createdAt,
      expiresAt: c.expiresAt,
      usedAt: c.usedAt,
      serverNow: now,
      status,
      statusReason,
    };
  });
}

/**
 * Issue a five-character registration code for authorized staff to share.
 * Active codes remain viewable by their permitted staff audience. Optionally bind to an email and/or an existing
 * roster Tutor (so registration links to that record instead of creating a new one).
 */
export async function issueAdminRegistrationCode(
  db: DomainDb,
  actorSession: { id: string; name?: string | null },
  input: {
    email?: string;
    tutorId?: string;
    label?: string;
    kind?: (typeof REGISTRATION_KINDS)[number];
    reason?: string;
  },
) {
  // If bound to a tutor, default the label/email from that tutor for the menu.
  const kind = input.kind ?? "TUTOR";
  const issued = await inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    const actor = await activeManagementActor(tx, actorSession.id);
    if (isManagementCode(kind) && input.tutorId)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Management invitations cannot link a tutor.",
      });
    let label = input.label?.trim() ? input.label.trim() : null;
    let email = input.email?.trim() ? input.email.trim().toLowerCase() : null;
    if (kind === "TUTOR" && input.tutorId) {
      const tutor = await tx.tutor.findUnique({
        where: { id: input.tutorId },
        select: { englishName: true, email: true },
      });
      if (!tutor)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tutor not found.",
        });
      label ??= tutor.englishName;
      email ??= tutor.email?.toLowerCase() ?? null;
    }
    const liveActorName = actor.name ?? actor.username ?? actorSession.name;
    const result = await issueRegistrationCode(
      {
        email,
        tutorId: kind === "TUTOR" ? (input.tutorId ?? null) : null,
        kind,
        label,
        issuedById: actor.id,
        issuedByName: liveActorName,
        skipLock: true,
      },
      tx,
    );
    await recordAudit(
      {
        userId: actor.id,
        userName: liveActorName,
        role: actor.role,
        action: `Issued a registration code${label ? ` for ${label}` : ""}`,
        entity: "RegistrationCode",
        entityId: result.id,
        reason: input.reason,
      },
      tx,
    );
    return { ...result, email };
  });
  // Retain this exact response object so deferred post-commit SMTP settles
  // `response.emailed` before tRPC serializes the result.
  const response = {
    id: issued.id,
    code: issued.code,
    expiresAt: issued.expiresAt,
    serverNow: new Date(),
    kind,
    emailed: false,
  };
  // Send SMTP invitation email best-effort after commit so mail I/O never holds DB locks.
  if (issued.email) {
    await deliverRegistrationCodeEmail(
      {
        email: issued.email,
        code: issued.code,
        kind,
        expiresAt: issued.expiresAt,
        deliveryReceipt: response,
      },
      db,
    );
  }
  return response;
}

/** Revoke an unused registration code (deletes it). Used codes stay for the record. */
export async function revokeAdminRegistrationCode(
  db: DomainDb,
  actorSession: { id: string; name?: string | null },
  input: { id: string; reason?: string },
) {
  return inTransaction(db, async (tx) => {
    // Canonical lock order: username-namespace -> User FOR SHARE (live actor check)
    // -> RegistrationCode FOR UPDATE so revoked actors get FORBIDDEN without an existence oracle.
    await lockUsernameNamespace(tx);
    const actor = await activeManagementActor(tx, actorSession.id);
    await tx.$queryRaw`SELECT id FROM "RegistrationCode" WHERE id = ${input.id} FOR UPDATE`;
    const code = await tx.registrationCode.findUnique({
      where: { id: input.id },
    });
    if (!code) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Registration code not found.",
      });
    }
    if (code.usedAt)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This code has already been used.",
      });
    await tx.registrationCode.delete({ where: { id: input.id } });
    if (code.crewApplicationId) {
      await tx.crewApplication.updateMany({
        where: { id: code.crewApplicationId, status: "ACCEPTED" },
        data: {
          status: "PENDING",
          decidedByName: null,
          decidedAt: null,
          decisionComment: null,
        },
      });
    }
    const issuance = await tx.auditLog.findFirst({
      where: {
        entity: "RegistrationCode",
        entityId: code.id,
        operation: "registration.issue",
      },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userName: actor.name ?? actor.username ?? actorSession.name,
        entity: "RegistrationCode",
        entityId: code.id,
        operation: "admin.revokeRegistrationCode",
        action: "Revoked unused registration invitation",
        approvalId: approvalScope.getStore(),
        details: {
          actorRole: actor.role,
          outcome: "APPLIED",
          kind: code.kind,
          issuedById: code.issuedById,
          before: { active: true },
          after: { active: false },
          crewApplicationId: code.crewApplicationId,
          originalActionId: issuance?.id ?? null,
          originalEvidence: issuance ? "RECORDED" : "LEGACY_UNAVAILABLE",
          ...(input.reason ? { reason: input.reason } : {}),
        },
      },
    });
    return { ok: true };
  });
}

export async function getAccountAcademicsWithHistory(
  db: DomainDb,
  userId: string,
) {
  return {
    ...(await accountAcademics(db, userId)),
    history: await db.academicConfirmation.findMany({
      where: {
        userId: { in: await accountHistoryIds(db, userId) },
      },
      orderBy: { confirmedAt: "desc" },
      take: 50,
    }),
  };
}

export async function updateAdminAccountAcademics(
  db: DomainDb,
  actorId: string,
  input: z.infer<typeof currentAcademicInput> & { userId: string },
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockAccountProfilesWithActors(tx, [input.userId], [actorId]);
    const actor = await activeManagementActor(tx, actorId, false, {
      prelocked: true,
    });
    const target = await tx.user.findUnique({
      where: { id: input.userId },
      select: { role: true },
    });
    if (!target) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "User not found.",
      });
    }
    assertCanMutateTargetUser({
      actorRole: actor.role,
      targetRole: target.role,
      action: "edit academics for",
    });
    return confirmCurrentAccountAcademics(tx, input.userId, input, {
      actorId,
      source: "STAFF",
      skipLock: true,
      skipProgramPeriodLock: true,
    });
  });
}

export async function updateAdminAccountProfile(
  db: DomainDb,
  actorSession: { id: string; name?: string | null },
  input: {
    userId: string;
    firstName?: string;
    lastName?: string;
    preferredName?: string | null;
    name: string;
    alternativeNames: string | null;
    expectedProfileVersion: number;
    reason?: string;
  },
) {
  return inTransaction(db, async (tx) => {
    await lockAccountProfilesWithActors(tx, [input.userId], [actorSession.id]);
    const actor = await activeManagementActor(tx, actorSession.id, false, {
      prelocked: true,
    });
    const target = await tx.user.findUnique({
      where: { id: input.userId },
      select: { role: true },
    });
    if (!target) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "User not found.",
      });
    }
    assertCanMutateTargetUser({
      actorRole: actor.role,
      targetRole: target.role,
      action: "edit the profile of",
    });
    const { reason, ...profileInput } = input;
    const updated = await updateAccountProfile(tx, input.userId, profileInput, {
      management: true,
      skipLock: true,
    });
    await recordAudit(
      {
        userId: actorSession.id,
        userName: actor.name ?? actor.username ?? actorSession.name,
        role: actor.role,
        operation: "admin.updateAccountProfile",
        action: "Updated account profile",
        entity: "User",
        entityId: input.userId,
        after: updated,
        reason,
      },
      tx,
    );
    return { profileVersion: updated.profileVersion };
  });
}

/** A grouped live login can be edited independently of the directory's chosen
 * representative. Returning its exact version keeps conflict reload explicit. */
export async function getAccountProfile(db: DomainDb, userId: string) {
  const row = await db.user.findUnique({
    where: { id: userId, mergedIntoId: null, recoveryVoidedAt: null },
    select: {
      id: true,
      name: true,
      email: true,
      username: true,
      firstName: true,
      lastName: true,
      preferredName: true,
      legacyName: true,
      alternativeNames: true,
      profileVersion: true,
    },
  });
  if (!row) throw new TRPCError({ code: "NOT_FOUND" });
  return { ...row, userId: row.id, name: row.name ?? row.email };
}

type RawDirectoryUserRow = {
  id: string;
  name: string | null;
  firstName: string | null;
  lastName: string | null;
  preferredName: string | null;
  legacyName: string | null;
  alternativeNames: string | null;
  profileVersion: number;
  personId: string | null;
  email: string;
  username: string | null;
  role: Role;
  canTranslate: boolean;
  tuteeMember: boolean;
  tutorAccessRevoked: boolean;
  crewStatus: CrewStatus | null;
  affiliation: string | null;
  suspendedAt: Date | null;
  emailVerifiedAt: Date | null;
  hasPassword: boolean;
  mustChangePassword: boolean;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  tutorId: string | null;
  apUserId: string | null;
  apStatus: AcademicStatus | null;
  apGradeLevel: number | null;
  apRawGrade: string | null;
  apSchoolYear: string | null;
  apConfirmedAt: Date | null;
  apReconfirmRequired: boolean | null;
  studentStatus: TuteeStatus | null;
  studentIntakeTermId: string | null;
  tutorEnglishName: string | null;
  tutorStatus: TutorStatus | null;
  tutorUsername: string | null;
  tutorGradeLevel: number | null;
  tutorAcademicallyGraduated: boolean | null;
  tutorEmail: string | null;
};

type DirectoryUserEntry = {
  id: string;
  name: string | null;
  firstName: string | null;
  lastName: string | null;
  preferredName: string | null;
  legacyName: string | null;
  alternativeNames: string | null;
  profileVersion: number;
  academicProfile: {
    userId: string;
    status: AcademicStatus;
    gradeLevel: number | null;
    rawGrade: string | null;
    schoolYear: string | null;
    confirmedAt: Date | null;
    reconfirmRequired: boolean;
  } | null;
  personId: string | null;
  email: string;
  username: string | null;
  role: Role;
  canTranslate: boolean;
  tuteeMember: boolean;
  tutorAccessRevoked: boolean;
  crewStatus: CrewStatus | null;
  affiliation: string | null;
  suspendedAt: Date | null;
  emailVerifiedAt: Date | null;
  passwordHash: string | null;
  mustChangePassword: boolean;
  student: { status: TuteeStatus; intakeTermId: string | null } | null;
  tutorId: string | null;
  tutor: {
    englishName: string;
    status: TutorStatus;
    username: string | null;
    gradeLevel: number | null;
    academicallyGraduated: boolean;
    email: string | null;
  } | null;
};

type DirectoryTutorSourceRow = {
  id: string;
  englishName: string;
  status: TutorStatus;
  username: string | null;
  gradeLevel: number | null;
  gradeSchoolYear: string | null;
  academicallyGraduated: boolean;
  email: string | null;
  personId: string | null;
  user: {
    id: string;
    email: string;
    passwordHash: string | null;
    emailVerifiedAt: Date | null;
    mustChangePassword: boolean;
    suspendedAt: Date | null;
  } | null;
  retainedOwner: {
    userId: string;
    user: { name: string | null; username: string | null };
  } | null;
};

/**
 * Unified account list for the Users & Roles page: every login plus any admin-created tutor
 * that doesn't have a login yet (so they can be invited from here). Each row carries the
 * tutor's account/setup status and a `isSelf` flag; `caller` lets the client gate controls
 * (coordinators may only send links + toggle their own "can tutor"). ADMIN or COORDINATOR only.
 */
export async function listAccountsDirectory<TRole extends string>(
  db: DomainDb,
  caller: { id: string; role: TRole },
) {
  const now = new Date();
  let allTerms: { id: string; schoolYear: string; active: boolean }[];
  let users: DirectoryUserEntry[];
  let tutorSources: DirectoryTutorSourceRow[];
  let openCodes: { tutorId: string | null; email: string | null }[];
  let historyOwners: { userId: string; tuteeId: string }[];
  let allAccountlessTutees: {
    id: string;
    personId: string | null;
    englishName: string;
    email: string | null;
    gradeLevel: string | null;
    academicallyGraduated: boolean;
    intakeTermId: string | null;
    status: TuteeStatus;
  }[];
  let historyIdsByUser: Map<string, string[]>;
  let tutorHistoryOwnerIds: Set<string>;
  let preloadedHistoryMappings:
    | readonly { sourceUserId: string; readerUserId: string | null }[]
    | undefined;
  let preloadedAccounts: Map<string, PreloadedDirectoryAccount> | undefined;

  if (isLivePrismaClient(db)) {
    const [
      termsRows,
      rawUsers,
      rawTutors,
      tutorOwnerships,
      retiredMappings,
      codeRows,
      studentOwnerRows,
      accountlessTuteeRows,
    ] = await Promise.all([
      db.term.findMany({
        select: { id: true, schoolYear: true, active: true },
      }),
      // Project credential readiness as a boolean inside Postgres so scrypt
      // passwordHash strings never cross the wire. Include any retired/voided
      // user still holding a tutorId in the same scan so Tutor.user attachment
      // needs zero extra User queries.
      db.$queryRaw<RawDirectoryUserRow[]>`
        SELECT
          u.id,
          u.name,
          u."firstName",
          u."lastName",
          u."preferredName",
          u."legacyName",
          u."alternativeNames",
          u."profileVersion",
          u."personId",
          u.email,
          u.username,
          u.role::text AS role,
          u."canTranslate",
          u."tuteeMember",
          u."tutorAccessRevoked",
          u."crewStatus"::text AS "crewStatus",
          u.affiliation,
          u."suspendedAt",
          u."emailVerifiedAt",
          (u."passwordHash" IS NOT NULL AND u."passwordHash" <> '') AS "hasPassword",
          u."mustChangePassword",
          u."mergedIntoId",
          u."recoveryVoidedAt",
          u."tutorId",
          ap."userId" AS "apUserId",
          ap.status::text AS "apStatus",
          ap."gradeLevel" AS "apGradeLevel",
          ap."rawGrade" AS "apRawGrade",
          ap."schoolYear" AS "apSchoolYear",
          ap."confirmedAt" AS "apConfirmedAt",
          ap."reconfirmRequired" AS "apReconfirmRequired",
          st.status::text AS "studentStatus",
          st."intakeTermId" AS "studentIntakeTermId",
          tu."englishName" AS "tutorEnglishName",
          tu.status::text AS "tutorStatus",
          tu.username AS "tutorUsername",
          tu."gradeLevel" AS "tutorGradeLevel",
          tu."academicallyGraduated" AS "tutorAcademicallyGraduated",
          tu.email AS "tutorEmail"
        FROM "User" u
        LEFT JOIN "AcademicProfile" ap ON ap."userId" = u.id
        LEFT JOIN "Tutee" st ON st.id = u."studentId"
        LEFT JOIN "Tutor" tu ON tu.id = u."tutorId"
        WHERE (u."mergedIntoId" IS NULL AND u."recoveryVoidedAt" IS NULL)
           OR u."tutorId" IS NOT NULL
        ORDER BY u.email ASC
      `,
      db.tutor.findMany({
        // Read exact destinations alongside accountless rows. Retained and
        // grouped sources must stay addressable without becoming login rows.
        orderBy: { englishName: "asc" },
        select: {
          id: true,
          englishName: true,
          status: true,
          username: true,
          gradeLevel: true,
          gradeSchoolYear: true,
          academicallyGraduated: true,
          email: true,
          personId: true,
        },
      }),
      db.tutorProfileOwnership.findMany({
        select: { tutorId: true, userId: true },
      }),
      db.retiredHistoryOwnership.findMany({
        where: { state: "ASSIGNED" },
        select: { sourceUserId: true, readerUserId: true },
      }),
      // Outstanding (unused, unexpired) registration codes — used to flag "invited" accounts.
      db.registrationCode.findMany({
        where: { usedAt: null, expiresAt: { gt: now } },
        select: { tutorId: true, email: true },
      }),
      db.studentProfileOwnership.findMany({
        select: { userId: true, tuteeId: true },
      }),
      db.tutee.findMany({
        where: { user: { is: null } },
        orderBy: [{ englishName: "asc" }, { id: "asc" }],
        select: {
          id: true,
          personId: true,
          englishName: true,
          email: true,
          gradeLevel: true,
          academicallyGraduated: true,
          intakeTermId: true,
          status: true,
        },
      }),
    ]);

    allTerms = termsRows;
    openCodes = codeRows;
    historyOwners = studentOwnerRows;
    allAccountlessTutees = accountlessTuteeRows;
    preloadedHistoryMappings = retiredMappings;

    const accountsById = new Map<string, PreloadedDirectoryAccount>();
    const userByTutorId = new Map<
      string,
      NonNullable<DirectoryTutorSourceRow["user"]>
    >();
    const liveUserEntries: DirectoryUserEntry[] = [];
    const liveUserIds = new Set<string>();

    for (const r of rawUsers) {
      accountsById.set(r.id, {
        id: r.id,
        mergedIntoId: r.mergedIntoId,
        recoveryVoidedAt: r.recoveryVoidedAt,
        name: r.name,
        email: r.email,
        username: r.username,
      });
      const credentialSentinel = r.hasPassword ? "set" : null;
      if (r.tutorId !== null) {
        userByTutorId.set(r.tutorId, {
          id: r.id,
          email: r.email,
          passwordHash: credentialSentinel,
          emailVerifiedAt: r.emailVerifiedAt,
          mustChangePassword: r.mustChangePassword,
          suspendedAt: r.suspendedAt,
        });
      }
      if (r.mergedIntoId === null && r.recoveryVoidedAt === null) {
        liveUserIds.add(r.id);
        liveUserEntries.push({
          id: r.id,
          name: r.name,
          firstName: r.firstName,
          lastName: r.lastName,
          preferredName: r.preferredName,
          legacyName: r.legacyName,
          alternativeNames: r.alternativeNames,
          profileVersion: r.profileVersion,
          academicProfile:
            r.apUserId !== null
              ? {
                  userId: r.apUserId,
                  status: r.apStatus!,
                  gradeLevel: r.apGradeLevel,
                  rawGrade: r.apRawGrade,
                  schoolYear: r.apSchoolYear,
                  confirmedAt: r.apConfirmedAt,
                  reconfirmRequired: r.apReconfirmRequired ?? true,
                }
              : null,
          personId: r.personId,
          email: r.email,
          username: r.username,
          role: r.role,
          canTranslate: r.canTranslate,
          tuteeMember: r.tuteeMember,
          tutorAccessRevoked: r.tutorAccessRevoked,
          crewStatus: r.crewStatus,
          affiliation: r.affiliation,
          suspendedAt: r.suspendedAt,
          emailVerifiedAt: r.emailVerifiedAt,
          passwordHash: credentialSentinel,
          mustChangePassword: r.mustChangePassword,
          student:
            r.studentStatus !== null
              ? {
                  status: r.studentStatus,
                  intakeTermId: r.studentIntakeTermId,
                }
              : null,
          tutorId: r.tutorId,
          tutor:
            r.tutorId !== null && r.tutorEnglishName !== null
              ? {
                  englishName: r.tutorEnglishName,
                  status: r.tutorStatus!,
                  username: r.tutorUsername,
                  gradeLevel: r.tutorGradeLevel,
                  academicallyGraduated: r.tutorAcademicallyGraduated ?? false,
                  email: r.tutorEmail,
                }
              : null,
        });
      }
    }

    users = liveUserEntries;

    // Uphold the "every account has a username" invariant: backfill any login that predates the
    // field (e.g. a bootstrap admin who never had a tutor record), then reflect the new handles.
    const missingUsername = users.filter(
      (u) =>
        !u.username &&
        (u.tutorId !== null || !["STUDENT", "VIEWER"].includes(u.role)),
    );
    const extraUserIdSet = new Set<string>();
    for (const mapping of retiredMappings) {
      if (
        mapping.readerUserId !== null &&
        liveUserIds.has(mapping.readerUserId) &&
        !accountsById.has(mapping.sourceUserId)
      ) {
        extraUserIdSet.add(mapping.sourceUserId);
      }
    }
    for (const ownership of tutorOwnerships) {
      if (!accountsById.has(ownership.userId)) {
        extraUserIdSet.add(ownership.userId);
      }
    }
    const extraUserIds = [...extraUserIdSet];

    const [extraAccounts] = await Promise.all([
      extraUserIds.length
        ? db.user.findMany({
            where: { id: { in: extraUserIds } },
            select: {
              id: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
              name: true,
              email: true,
              username: true,
            },
          })
        : Promise.resolve([]),
      missingUsername.length > 0
        ? (async () => {
            const sortedMissing = [...missingUsername].sort((a, b) =>
              a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
            );
            for (const u of sortedMissing) {
              await ensureUserUsername(u.id, db, {
                preserveProfileVersion: true,
              });
            }
            const filled = await db.user.findMany({
              where: { id: { in: missingUsername.map((u) => u.id) } },
              select: { id: true, username: true, profileVersion: true },
            });
            const byId = new Map(filled.map((f) => [f.id, f]));
            for (const u of missingUsername) {
              const current = byId.get(u.id);
              if (current) {
                u.username = current.username;
                u.profileVersion = current.profileVersion;
                const preloaded = accountsById.get(u.id);
                if (preloaded) {
                  preloaded.username = current.username;
                }
              }
            }
          })()
        : Promise.resolve(),
    ]);
    for (const extra of extraAccounts) {
      accountsById.set(extra.id, extra);
    }

    preloadedAccounts = accountsById;

    historyIdsByUser = new Map<string, string[]>();
    for (const id of liveUserIds) {
      historyIdsByUser.set(id, [id]);
    }
    for (const mapping of retiredMappings) {
      if (!mapping.readerUserId) continue;
      const bucket = historyIdsByUser.get(mapping.readerUserId);
      if (!bucket) continue;
      const original = accountsById.get(mapping.sourceUserId);
      if (
        original?.mergedIntoId &&
        !original.recoveryVoidedAt &&
        !bucket.includes(mapping.sourceUserId)
      ) {
        bucket.push(mapping.sourceUserId);
      }
    }
    for (const [id, ids] of historyIdsByUser) {
      if (ids.length > 2) {
        const [selfId, ...originals] = ids;
        originals.sort();
        historyIdsByUser.set(id, [selfId!, ...originals]);
      }
    }

    tutorHistoryOwnerIds = new Set(tutorOwnerships.map((o) => o.userId));
    const retainedOwnerByTutorId = new Map<
      string,
      NonNullable<DirectoryTutorSourceRow["retainedOwner"]>
    >();
    for (const ownership of tutorOwnerships) {
      const ownerAccount = accountsById.get(ownership.userId);
      if (ownerAccount) {
        retainedOwnerByTutorId.set(ownership.tutorId, {
          userId: ownership.userId,
          user: {
            name: ownerAccount.name,
            username: ownerAccount.username,
          },
        });
      }
    }

    tutorSources = rawTutors.map((tu) => ({
      ...tu,
      user: userByTutorId.get(tu.id) ?? null,
      retainedOwner: retainedOwnerByTutorId.get(tu.id) ?? null,
    }));
  } else {
    const [
      termsRows,
      userRowsOrm,
      tutorSourceRowsOrm,
      codeRows,
      studentOwnerRows,
      accountlessTuteeRows,
    ] = await Promise.all([
      db.term.findMany({
        select: { id: true, schoolYear: true, active: true },
      }),
      db.user.findMany({
        where: { mergedIntoId: null, recoveryVoidedAt: null },
        orderBy: { email: "asc" },
        select: {
          id: true,
          name: true,
          firstName: true,
          lastName: true,
          preferredName: true,
          legacyName: true,
          alternativeNames: true,
          profileVersion: true,
          academicProfile: true,
          personId: true,
          email: true,
          username: true,
          role: true,
          canTranslate: true,
          tuteeMember: true,
          tutorAccessRevoked: true,
          crewStatus: true,
          affiliation: true,
          suspendedAt: true,
          emailVerifiedAt: true,
          passwordHash: true,
          mustChangePassword: true,
          student: { select: { status: true, intakeTermId: true } },
          tutorId: true,
          tutor: {
            select: {
              englishName: true,
              status: true,
              username: true,
              gradeLevel: true,
              academicallyGraduated: true,
              email: true,
            },
          },
        },
      }),
      db.tutor.findMany({
        // Read exact destinations alongside accountless rows. Retained and
        // grouped sources must stay addressable without becoming login rows.
        orderBy: { englishName: "asc" },
        select: {
          id: true,
          englishName: true,
          status: true,
          username: true,
          gradeLevel: true,
          gradeSchoolYear: true,
          academicallyGraduated: true,
          email: true,
          personId: true,
          user: {
            select: {
              id: true,
              email: true,
              passwordHash: true,
              emailVerifiedAt: true,
              mustChangePassword: true,
              suspendedAt: true,
            },
          },
          retainedOwner: {
            select: {
              userId: true,
              user: { select: { name: true, username: true } },
            },
          },
        },
      }),
      // Outstanding (unused, unexpired) registration codes — used to flag "invited" accounts.
      db.registrationCode.findMany({
        where: { usedAt: null, expiresAt: { gt: now } },
        select: { tutorId: true, email: true },
      }),
      db.studentProfileOwnership.findMany({
        select: { userId: true, tuteeId: true },
      }),
      db.tutee.findMany({
        where: { user: { is: null } },
        orderBy: [{ englishName: "asc" }, { id: "asc" }],
        select: {
          id: true,
          personId: true,
          englishName: true,
          email: true,
          gradeLevel: true,
          academicallyGraduated: true,
          intakeTermId: true,
          status: true,
        },
      }),
    ]);

    allTerms = termsRows;
    users = userRowsOrm;
    tutorSources = tutorSourceRowsOrm;
    openCodes = codeRows;
    historyOwners = studentOwnerRows;
    allAccountlessTutees = accountlessTuteeRows;

    const missingUsername = users.filter(
      (u) =>
        !u.username &&
        (u.tutorId !== null || !["STUDENT", "VIEWER"].includes(u.role)),
    );
    if (missingUsername.length > 0) {
      const sortedMissing = [...missingUsername].sort((a, b) =>
        a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
      );
      for (const u of sortedMissing) {
        await ensureUserUsername(u.id, db, { preserveProfileVersion: true });
      }
      const filled = await db.user.findMany({
        where: { id: { in: missingUsername.map((u) => u.id) } },
        select: { id: true, username: true, profileVersion: true },
      });
      const byId = new Map(filled.map((f) => [f.id, f]));
      for (const u of missingUsername) {
        const current = byId.get(u.id);
        if (current) {
          u.username = current.username;
          u.profileVersion = current.profileVersion;
        }
      }
    }

    historyIdsByUser = await accountHistoryIdsBatch(
      db,
      users.map((u) => u.id),
    );
    const allResolvedOwnerIds = [
      ...new Set([...historyIdsByUser.values()].flat()),
    ];
    const retainedTutorOwners = allResolvedOwnerIds.length
      ? await db.tutorProfileOwnership.findMany({
          where: { userId: { in: allResolvedOwnerIds } },
          select: { userId: true },
        })
      : [];
    tutorHistoryOwnerIds = new Set(
      retainedTutorOwners.map((owner) => owner.userId),
    );
  }

  const term = allTerms.find((row) => row.active) ?? null;

  const codedTutorIds = new Set(
    openCodes.map((c) => c.tutorId).filter(Boolean) as string[],
  );
  const codedEmails = new Set(
    openCodes.map((c) => c.email?.toLowerCase()).filter(Boolean) as string[],
  );
  const hasOpenCode = (
    tutorId: string | null,
    email: string | null | undefined,
  ) =>
    (tutorId != null && codedTutorIds.has(tutorId)) ||
    (!!email && codedEmails.has(email.toLowerCase()));

  const historicalOwnerIds = new Set(
    historyOwners.map((owner) => owner.userId),
  );
  const userRows = users.map((u) => {
    const ownerIds = historyIdsByUser.get(u.id) ?? [];
    const academic = academicSummary(u.academicProfile, term?.schoolYear);
    return {
      userId: u.id,
      personId: u.personId,
      tuteeId: null as string | null,
      name: u.name ?? u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      preferredName: u.preferredName,
      legacyName: u.legacyName,
      alternativeNames: u.alternativeNames,
      profileVersion: u.profileVersion,
      emailVerifiedAt: u.emailVerifiedAt,
      email: u.email,
      username: u.username ?? u.tutor?.username ?? null,
      role: u.role,
      isSelf: u.id === caller.id,
      tutorId: u.tutorId,
      tutor: u.tutor,
      tutorStatus: u.tutor?.status ?? null,
      classOf: academic.expectedGraduationYear,
      academic,
      canTranslate: u.canTranslate,
      tuteeMember: u.tuteeMember,
      hasTuteeHistory:
        ownerIds.some((id) => historicalOwnerIds.has(id)) ||
        (!!u.student && isHistoricalTutee(u.student, term?.id ?? null)),
      hasTutorHistory: ownerIds.some((id) => tutorHistoryOwnerIds.has(id)),
      currentTutee:
        u.tuteeMember &&
        !!u.student &&
        !isHistoricalTutee(u.student, term?.id ?? null),
      tutorAccessRevoked: u.tutorAccessRevoked,
      crewStatus: u.crewStatus,
      tutorHasEmail: !!u.tutor?.email,
      // Viewer (VIEWER) identity + suspension state, for the suspend/reinstate controls.
      affiliation: u.affiliation,
      suspended: !!u.suspendedAt,
      // registered = finished setup; setup = login exists but not finished; (no "none"/"invited"
      // here — those only apply to login-less tutors below).
      account: hasReadyCredentials(u) ? "registered" : "setup",
    };
  });

  const tutorRows = tutorSources
    .filter((tu) => !tu.user && !tu.retainedOwner)
    .map((tu) => ({
      userId: null,
      personId: tu.personId,
      tuteeId: null as string | null,
      name: tu.englishName,
      firstName: null,
      lastName: null,
      preferredName: null,
      legacyName: tu.englishName,
      alternativeNames: null,
      profileVersion: null,
      emailVerifiedAt: null,
      email: tu.email,
      username: tu.username,
      role: null,
      isSelf: false,
      tutorId: tu.id,
      tutor: {
        englishName: tu.englishName,
        status: tu.status,
        username: tu.username,
        gradeLevel: tu.gradeLevel,
        email: tu.email,
      },
      tutorStatus: tu.status,
      classOf: null,
      academic: academicSummary(
        {
          ...legacyAcademic(tu.gradeLevel, tu.academicallyGraduated),
          schoolYear: tu.gradeSchoolYear,
        },
        tu.gradeSchoolYear,
      ),
      canTranslate: false,
      tuteeMember: false,
      currentTutee: false,
      hasTuteeHistory: false,
      hasTutorHistory: false,
      tutorAccessRevoked: false,
      crewStatus: null,
      tutorHasEmail: !!tu.email,
      affiliation: null,
      suspended: false,
      // invited = a registration code is outstanding; none = no login and no code.
      account: hasOpenCode(tu.id, tu.email) ? "invited" : "none",
    }));

  // Accountless tutees are real participant records too. A retained or current
  // owner already represents them; names and email addresses never hide a row.
  const historyOwnerTuteeIds = new Set(
    historyOwners.map((owner) => owner.tuteeId),
  );
  const unlinkedTutees = allAccountlessTutees.filter(
    (student) => !historyOwnerTuteeIds.has(student.id),
  );
  const tuteePeriods = new Map(
    allTerms.map((period) => [period.id, period.schoolYear]),
  );
  const tuteeRows = unlinkedTutees.map((student) => ({
    userId: null,
    personId: student.personId,
    tuteeId: student.id,
    name: student.englishName,
    firstName: null,
    lastName: null,
    preferredName: null,
    legacyName: student.englishName,
    alternativeNames: null,
    profileVersion: null,
    emailVerifiedAt: null,
    email: student.email,
    username: null,
    role: null,
    isSelf: false,
    tutorId: null,
    tutor: null,
    tutorStatus: null,
    classOf: null,
    academic: academicSummary(
      {
        ...legacyAcademic(student.gradeLevel, student.academicallyGraduated),
        schoolYear: tuteePeriods.get(student.intakeTermId ?? "") ?? null,
      },
      tuteePeriods.get(student.intakeTermId ?? ""),
    ),
    canTranslate: false,
    tuteeMember: false,
    currentTutee: !isHistoricalTutee(student, term?.id ?? null),
    hasTuteeHistory: isHistoricalTutee(student, term?.id ?? null),
    hasTutorHistory: false,
    tutorAccessRevoked: false,
    crewStatus: null,
    tutorHasEmail: false,
    affiliation: null,
    suspended: false,
    account: "none",
  }));

  return {
    caller: { id: caller.id, role: caller.role },
    rows: await groupDirectoryRows(
      db,
      [...userRows, ...tutorRows, ...tuteeRows],
      tutorSources.map(
        (source): TutorDirectorySource => ({
          personId: source.personId,
          userId: source.user?.id ?? null,
          retainedOwnerId: source.retainedOwner?.userId ?? null,
          destination: {
            tutorId: source.id,
            name: source.englishName,
            username: source.username,
            status: source.status,
            // Readiness belongs to this direct login only. An invitation requires
            // the exact source ID; an email match never supplies destination state.
            account: source.user
              ? hasReadyCredentials(source.user)
                ? "registered"
                : "setup"
              : source.retainedOwner
                ? null
                : codedTutorIds.has(source.id)
                  ? "invited"
                  : "none",
            hasEmail: !!(source.user?.email ?? source.email),
            suspended: !!source.user?.suspendedAt,
            retainedOwnerName: source.retainedOwner
              ? (source.retainedOwner.user.name ??
                source.retainedOwner.user.username ??
                "")
              : null,
          },
        }),
      ),
      {
        studentOwners: historyOwners,
        preloadedStudentOwners: historyOwners,
        preloadedHistoryMappings,
        preloadedAccounts,
      },
    ),
  };
}

/** Pending reinstatement appeals from suspended users. */
export function listPendingAppeals(db: DomainDb) {
  return db.accountAppeal
    .findMany({
      where: { state: "PENDING" },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        message: true,
        createdAt: true,
        user: {
          select: {
            id: true,
            name: true,
            username: true,
            affiliation: true,
            suspendedAt: true,
            suspendedReason: true,
            refreshAuthorityRevision: true,
          },
        },
      },
    })
    .then((rows) =>
      rows.map((r) => ({
        id: r.id,
        message: r.message,
        createdAt: r.createdAt,
        userId: r.user.id,
        name: r.user.name ?? r.user.username ?? "—",
        affiliation: r.user.affiliation,
        restriction: {
          suspendedAt: r.user.suspendedAt,
          reason: r.user.suspendedReason,
          authorityRevision: r.user.refreshAuthorityRevision,
        },
      })),
    );
}
