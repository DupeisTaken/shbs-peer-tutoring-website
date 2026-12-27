import { TRPCError } from "@trpc/server";
import type { NotificationEvent } from "~/lib/notification-events";
import {
  applicablePolicySlugs,
  policyActionTarget,
  type PolicySlug,
} from "~/lib/policy-evidence";
import { isPlainRecord } from "~/lib/is-plain-record";
import { createMissingPhoneChecker } from "~/lib/signup-contact-config";
import {
  isActiveSubjectDrop,
  requiresQuarterWithdrawal,
} from "~/lib/subject-drop";
import { requestInvalidity } from "~/server/request-invalidity-core";
import { lockStudentRequestReview } from "~/server/request-review";
import { lockAccountProfile } from "../account-profile-lock";
import { isOverdueUnconfirmedSurvey } from "../live-unconfirmed-survey";
import {
  namedNotificationDetail,
  notificationData,
} from "../notifications/create";
import {
  executionPairingId,
  supersededPairingIds,
} from "../participant-execution";
import {
  accountPolicyIds,
  currentPolicy,
  findAccountPolicy,
  lockPolicy,
  publishedPoliciesBatch,
  requirePolicy,
} from "../policy-acceptance";
import { getSignupSettingsBundle } from "../program/signup-fields";
import {
  withRecoveryDeliverySource,
  type RecoveryDeliverySource,
} from "../recovery/delivery-effects";
import { requireSchoolParticipation } from "../school-departure";
import { ownedStudentIds } from "../student-ownership";
import {
  studentRequestExecutionAssignments,
  studentRequestExecutionAssignmentsBatch,
} from "../student-request-execution";
import { studentScheduleDetail } from "../student-request-state";
import {
  currentStudentSignupPayload,
  effectiveStudentSignupEditedAt,
} from "../student-signup-answers";
import { assertSignupTuteeActive } from "../student-signup-state";
import { surveyInput } from "../student-survey";
import type { DomainDb, TransactionDb } from "../transactions";
import { inTransaction } from "../transactions";
import { consumeStudentAction, fail } from "./tickets";

export async function lockedRequest(tx: TransactionDb, id: string) {
  const initial = await tx.studentSurvey.findUnique({ where: { id } });
  if (!initial) throw new TRPCError({ code: "NOT_FOUND" });
  await lockStudentRequestReview(tx, initial);
  await tx.$queryRaw`SELECT id FROM "Term" WHERE id = ${initial.intakeTermId} FOR SHARE`;
  const row = await tx.studentSurvey.findUniqueOrThrow({ where: { id } });
  const term = await tx.term.findUnique({ where: { id: row.intakeTermId } });
  if (!term?.active || row.state !== "OPEN")
    fail(
      "This request is processed or belongs to an ended quarter. It cannot be reactivated.",
    );
  if (
    !row.confirmedAt &&
    row.verificationDueAt &&
    row.verificationDueAt <= new Date()
  )
    fail("The verification deadline passed. Submit a new request.");
  return row;
}

export async function assertOwnedSurveyActor(
  tx: TransactionDb,
  userId: string,
  id: string,
) {
  const user = await tx.user.findUnique({ where: { id: userId } });
  if (
    !user ||
    user.role === "VIEWER" ||
    user.suspendedAt ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    !user.tuteeMember
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  const initial = await tx.studentSurvey.findUnique({ where: { id } });
  if (
    !initial?.confirmedAt ||
    !initial.tuteeId ||
    !(await ownedStudentIds(tx, userId)).includes(initial.tuteeId)
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  return initial;
}

export async function ownedRequest(
  tx: TransactionDb,
  userId: string,
  id: string,
) {
  // Verify actor eligibility and survey ownership BEFORE locking or checking
  // term/state/deadline so nonexistent or foreign survey IDs never acquire
  // foreign locks or leak existence/state via NOT_FOUND / PRECONDITION_FAILED.
  const initial = await assertOwnedSurveyActor(tx, userId, id);
  await lockStudentRequestReview(tx, initial);
  await tx.$queryRaw`SELECT id FROM "Term" WHERE id = ${initial.intakeTermId} FOR SHARE`;
  const row = await tx.studentSurvey.findUnique({ where: { id } });
  if (
    !row?.confirmedAt ||
    !row.tuteeId ||
    !(await ownedStudentIds(tx, userId)).includes(row.tuteeId)
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  const term = await tx.term.findUnique({ where: { id: row.intakeTermId } });
  if (!term?.active || row.state !== "OPEN")
    fail(
      "This request is processed or belongs to an ended quarter. It cannot be reactivated.",
    );
  await assertSignupTuteeActive(
    tx,
    row.tuteeId,
    "This request is processed or belongs to an ended quarter. It cannot be reactivated.",
  );
  await requirePolicy(tx, userId, "tutee-policy");
  return row;
}

export async function requestRequiresWithdrawal(
  tx: TransactionDb,
  row: {
    id: string;
    tuteeId: string | null;
    intakeTermId: string;
    firstAssignedAt: Date | null;
  },
) {
  if (requiresQuarterWithdrawal({ firstAssignedAt: row.firstAssignedAt }))
    return true;
  if ((await studentRequestExecutionAssignments(tx, row)).length > 0)
    return true;
  const approvedDrops = await tx.studentRequestReview.count({
    where: { surveyId: row.id, kind: "SUBJECT_DROP", state: "APPROVED" },
  });
  return approvedDrops > 0;
}

export async function notifyLegacySchedule(
  tx: TransactionDb,
  tuteeId: string,
  tutorUserId: string,
  event: NotificationEvent,
  pairingId?: string | null,
  termId?: string | null,
  recoverySource?: RecoveryDeliverySource,
) {
  const student = await tx.tutee.findUnique({
    where: { id: tuteeId },
    select: { englishName: true },
  });
  const { managementNotificationRecipients } =
    await import("../notifications/create");
  const managers = await managementNotificationRecipients(tx, event);
  const users = await tx.user.findMany({
    where: {
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      OR: [
        { id: { in: managers.map((manager) => manager.id) } },
        { id: tutorUserId },
        { studentId: tuteeId },
      ],
    },
    select: { id: true, role: true, tutorId: true },
  });
  const detail = pairingId
    ? await studentScheduleDetail(
        tx,
        pairingId,
        student?.englishName ?? "—",
        event,
      )
    : undefined;
  const period =
    event.startsWith("student_withdrawal_") && termId
      ? await tx.term.findUnique({
          where: { id: termId },
          select: { name: true },
        })
      : null;
  await withRecoveryDeliverySource(
    tx,
    recoverySource ?? { entity: "Tutee", recordId: tuteeId },
    () =>
      tx.notification.createMany({
        data: users.map((user) => ({
          userId: user.id,
          ...notificationData(
            event,
            undefined,
            detail ??
              (student
                ? namedNotificationDetail(
                    event,
                    `${student.englishName}${period ? ` (${period.name})` : ""}`,
                  )
                : undefined),
          ),
          link: ["HEAD", "ADMIN"].includes(user.role)
            ? "/admin/requests"
            : user.tutorId
              ? "/dashboard"
              : "/student",
        })),
      }),
  );
}

export async function acceptStudentPolicy(
  db: DomainDb,
  userId: string,
  revision: string,
  ticket: string,
  slug: PolicySlug = "tutee-policy",
) {
  return inTransaction(db, async (tx) => {
    // Canonical order: username-namespace -> account-profile:<userId> -> User FOR UPDATE -> policy:<slug>.
    await lockAccountProfile(tx, userId);
    await lockPolicy(tx, slug);
    const policy = await currentPolicy(tx, slug);
    if (policy.revision !== revision)
      fail("The policy changed again. Reload and read the latest version.");
    await consumeStudentAction(
      tx,
      ticket,
      userId,
      "POLICY",
      policyActionTarget(slug, revision),
    );
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    if (
      user.role === "VIEWER" ||
      user.suspendedAt ||
      user.mergedIntoId ||
      user.recoveryVoidedAt ||
      (slug !== "tutee-policy" &&
        (!applicablePolicySlugs(user).includes(slug) ||
          user.tutorAccessRevoked))
    )
      throw new TRPCError({ code: "FORBIDDEN" });
    await requireSchoolParticipation(tx, userId);
    await tx.policyAcceptance.upsert({
      where: { userId_slug_revision: { userId, slug: policy.slug, revision } },
      update: {},
      create: {
        userId,
        slug: policy.slug,
        revision,
        snapshot: policy.documents,
        signature: user.name ?? user.email,
        acceptedAt: new Date(),
      },
    });
    if (slug === "tutee-policy")
      await tx.user.update({
        where: { id: userId },
        data: { tuteeMember: true, profileVersion: { increment: 1 } },
      });
    return { ok: true };
  });
}

export async function studentPolicyStatus(
  db: DomainDb,
  userId: string,
  tuteeEntry = false,
  expectedHistoryRevision?: number,
) {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      studentId: true,
      tutorId: true,
      tutorAccessRevoked: true,
      tuteeMember: true,
      role: true,
      suspendedAt: true,
      emailVerifiedAt: true,
      mustChangePassword: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      historyAccessRevision: true,
      schoolDeparture: true,
    },
  });
  if (
    !user ||
    user.suspendedAt ||
    user.role === "VIEWER" ||
    !user.emailVerifiedAt ||
    user.mustChangePassword ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    (expectedHistoryRevision !== undefined &&
      user.historyAccessRevision !== expectedHistoryRevision) ||
    user.schoolDeparture?.reason
  )
    return null;
  // An unpublished membership must not hide another membership's published review.
  // Only publication absence is a setup state; database errors still propagate.
  const slugs = tuteeEntry
    ? (["tutee-policy"] as const)
    : applicablePolicySlugs(user);
  if (slugs.length === 0) return null;

  const [publishedBySlug, policyUserIds] = await Promise.all([
    publishedPoliciesBatch(db, slugs),
    accountPolicyIds(db, userId),
  ]);
  const publishedPairs = slugs.flatMap((slug) => {
    const policy = publishedBySlug.get(slug);
    return policy ? [{ slug: policy.slug, revision: policy.revision }] : [];
  });
  const acceptedKeys = new Set<string>();
  const canBatchAcceptances =
    typeof db.policyAcceptance?.findMany === "function";
  if (
    canBatchAcceptances &&
    policyUserIds.length > 0 &&
    publishedPairs.length > 0
  ) {
    const acceptances = await db.policyAcceptance.findMany({
      where: {
        userId: { in: policyUserIds },
        OR: publishedPairs.map(({ slug, revision }) => ({ slug, revision })),
      },
      select: { slug: true, revision: true },
    });
    for (const row of acceptances) {
      acceptedKeys.add(`${row.slug}:${row.revision}`);
    }
  }

  const missingSlugs: PolicySlug[] = [];
  for (const slug of slugs) {
    const policy = publishedBySlug.get(slug);
    if (!policy) {
      missingSlugs.push(slug);
      continue;
    }
    const accepted = canBatchAcceptances
      ? acceptedKeys.has(`${policy.slug}:${policy.revision}`)
      : Boolean(
          await findAccountPolicy(
            db,
            userId,
            policy.slug,
            policy.revision,
            policyUserIds,
          ),
        );
    if (!accepted || (tuteeEntry && !user.tuteeMember))
      return { state: "review" as const, ...policy };
  }
  if (missingSlugs.length)
    return {
      state: "setup" as const,
      missingSlugs,
      canManagePolicies: ["HEAD", "ADMIN", "COORDINATOR"].includes(user.role),
    };
  return null;
}

/**
 * Batched equivalent of `studentScheduleRequestSources` for a tutor's active roster.
 * Resolves all active members' schedule-request sources in O(1) SQL queries instead
 * of ~10 queries per tutee.
 */
export async function batchStudentScheduleRequestSources(
  db: DomainDb,
  tutorId: string,
  members: readonly { pairingId: string; tuteeId: string; termId: string }[],
) {
  const result = new Map<
    string,
    {
      sources: {
        surveyId: string;
        sourceTuteeId: string;
        name: string;
        termId: string;
        termName: string;
        submittedAt: Date;
        pending: boolean;
        verified: boolean;
        verificationDueAt: Date | null;
        editedAt: Date | null;
      }[];
      legacy: boolean;
    }
  >();
  if (!members.length) return result;

  const keyOf = (pairingId: string, tuteeId: string) =>
    `${pairingId}:${tuteeId}`;
  const pairingIds = [...new Set(members.map((m) => m.pairingId))];
  const tuteeIds = [...new Set(members.map((m) => m.tuteeId))];

  const [authorizedMembers, successors, maps, directSurveys] =
    await Promise.all([
      db.pairingTutee.findMany({
        where: {
          OR: members.map((m) => ({
            pairingId: m.pairingId,
            tuteeId: m.tuteeId,
          })),
          pairing: { tutorId, term: { active: true } },
          tutee: { status: { not: "INACTIVE" } },
        },
        select: {
          pairingId: true,
          tuteeId: true,
          pairing: {
            select: { termId: true, term: { select: { name: true } } },
          },
        },
      }),
      db.pairingExecutionSuccessor.findMany({
        select: { sourcePairingId: true, targetPairingId: true },
      }),
      db.studentRequestExecutionAssignment.findMany({
        where: {
          pairingId: { in: pairingIds },
          tuteeId: { in: tuteeIds },
        },
        select: { surveyId: true, pairingId: true, tuteeId: true },
      }),
      db.studentSurvey.findMany({
        where: { tuteeId: { in: tuteeIds } },
        select: { id: true, tuteeId: true },
      }),
    ]);

  const supersededSet = new Set(successors.map((s) => s.sourcePairingId));
  const authorizedByKey = new Map(
    authorizedMembers.map((m) => [
      keyOf(m.pairingId, m.tuteeId),
      {
        termId: m.pairing.termId,
        termName: m.pairing.term?.name ?? "",
      },
    ]),
  );
  // Enforce exact parity with `studentScheduleRequestSources`: every requested
  // member must belong to `tutorId` in an active term, be non-INACTIVE, and not
  // be superseded.
  for (const member of members) {
    const k = keyOf(member.pairingId, member.tuteeId);
    if (supersededSet.has(member.pairingId) || !authorizedByKey.has(k)) {
      throw new TRPCError({ code: "FORBIDDEN" });
    }
  }
  const verifiedTermIds = [
    ...new Set([...authorizedByKey.values()].map((entry) => entry.termId)),
  ];

  const successorBySource = new Map(
    successors.map((s) => [s.sourcePairingId, s.targetPairingId]),
  );
  const resolvePairingId = (sourcePairingId: string) => {
    const seen = new Set<string>();
    let id = sourcePairingId;
    for (;;) {
      if (seen.has(id))
        throw new TRPCError({
          code: "CONFLICT",
          message: "Assignment execution needs review.",
        });
      seen.add(id);
      const next = successorBySource.get(id);
      if (!next) return id;
      id = next;
    }
  };

  const mapsByKey = new Map<string, string[]>();
  for (const mapping of maps) {
    const k = keyOf(mapping.pairingId, mapping.tuteeId);
    const list = mapsByKey.get(k);
    if (list) list.push(mapping.surveyId);
    else mapsByKey.set(k, [mapping.surveyId]);
  }
  const directByTutee = new Map<string, string>();
  for (const survey of directSurveys) {
    if (survey.tuteeId) directByTutee.set(survey.tuteeId, survey.id);
  }

  const candidateSurveyIds = new Set<string>();
  for (const member of members) {
    const mapped = mapsByKey.get(keyOf(member.pairingId, member.tuteeId)) ?? [];
    for (const id of mapped) candidateSurveyIds.add(id);
    const directId = directByTutee.get(member.tuteeId);
    if (directId) candidateSurveyIds.add(directId);
  }

  const possibleSurveys = candidateSurveyIds.size
    ? await db.studentSurvey.findMany({
        where: {
          id: { in: [...candidateSurveyIds] },
          state: "OPEN",
          intakeTermId: { in: verifiedTermIds },
        },
        include: {
          reviews: {
            where: { state: "PENDING", kind: "SCHEDULE_CONFLICT" },
            select: { pairingId: true },
          },
        },
        orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
      })
    : [];

  const assignmentsBySurvey = await studentRequestExecutionAssignmentsBatch(
    db,
    possibleSurveys,
    successors,
  );
  const surveysById = new Map(possibleSurveys.map((s) => [s.id, s]));

  for (const member of members) {
    const k = keyOf(member.pairingId, member.tuteeId);
    const authorized = authorizedByKey.get(k)!;
    const mappedIds = mapsByKey.get(k) ?? [];
    const directId = directByTutee.get(member.tuteeId);
    const memberSurveyIds = new Set<string>([
      ...mappedIds,
      ...(directId ? [directId] : []),
    ]);
    const memberSurveys = [...memberSurveyIds]
      .map((id) => surveysById.get(id))
      .filter(
        (s): s is (typeof possibleSurveys)[number] =>
          s?.intakeTermId === authorized.termId,
      )
      .sort(
        (a, b) =>
          +a.submittedAt - +b.submittedAt ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    const termName = authorized.termName;
    const sources = [];
    for (const row of memberSurveys) {
      const assignments = assignmentsBySurvey.get(row.id) ?? [];
      if (
        !assignments.some(
          (assignment) =>
            assignment.pairingId === member.pairingId &&
            assignment.tuteeId === member.tuteeId,
        )
      )
        continue;
      const payload = currentStudentSignupPayload(row);
      let pending = false;
      for (const review of row.reviews) {
        if (
          review.pairingId &&
          resolvePairingId(review.pairingId) === member.pairingId
        )
          pending = true;
      }
      sources.push({
        surveyId: row.id,
        sourceTuteeId: row.tuteeId!,
        name:
          typeof payload.englishName === "string" ? payload.englishName : "—",
        termId: row.intakeTermId,
        termName,
        submittedAt: row.submittedAt,
        pending,
        verified: !!row.confirmedAt,
        verificationDueAt: row.verificationDueAt,
        editedAt: effectiveStudentSignupEditedAt(row),
      });
    }
    result.set(k, { sources, legacy: !mappedIds.length && !directId });
  }
  return result;
}

/** The tutor may inspect only original requests owning this exact current member.
 * Survey signatures, contact details and policy evidence never leave this read. */
export async function studentScheduleRequestSources(
  db: DomainDb,
  tutorId: string,
  tuteeId: string,
  pairingId: string,
) {
  const member = await db.pairingTutee.findFirst({
    where: {
      pairingId,
      tuteeId,
      pairing: { tutorId, term: { active: true } },
      tutee: { status: { not: "INACTIVE" } },
    },
    select: { pairing: { select: { termId: true } } },
  });
  if (!member || (await supersededPairingIds(db)).includes(pairingId))
    throw new TRPCError({ code: "FORBIDDEN" });
  const maps = await db.studentRequestExecutionAssignment.findMany({
    where: { pairingId, tuteeId },
  });
  const direct = await db.studentSurvey.findUnique({
    where: { tuteeId },
    select: { id: true },
  });
  const possible = await db.studentSurvey.findMany({
    where: {
      id: {
        in: [
          ...maps.map((mapping) => mapping.surveyId),
          ...(direct ? [direct.id] : []),
        ],
      },
      state: "OPEN",
      intakeTermId: member.pairing.termId,
    },
    include: {
      reviews: {
        where: { state: "PENDING", kind: "SCHEDULE_CONFLICT" },
        select: { pairingId: true },
      },
    },
    orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
  });
  const term = await db.term.findUniqueOrThrow({
    where: { id: member.pairing.termId },
    select: { name: true },
  });
  const sources = [];
  for (const row of possible) {
    if (
      !(await studentRequestExecutionAssignments(db, row)).some(
        (assignment) =>
          assignment.pairingId === pairingId && assignment.tuteeId === tuteeId,
      )
    )
      continue;
    const payload = currentStudentSignupPayload(row);
    let pending = false;
    for (const review of row.reviews)
      if (
        review.pairingId &&
        (await executionPairingId(db, review.pairingId)) === pairingId
      )
        pending = true;
    sources.push({
      surveyId: row.id,
      sourceTuteeId: row.tuteeId!,
      name: typeof payload.englishName === "string" ? payload.englishName : "—",
      termId: row.intakeTermId,
      termName: term.name,
      submittedAt: row.submittedAt,
      pending,
      verified: !!row.confirmedAt,
      verificationDueAt: row.verificationDueAt,
      editedAt: effectiveStudentSignupEditedAt(row),
    });
  }
  // A released or closed survey never turns into a new legacy request.
  return { sources, legacy: !maps.length && !direct };
}

type NormalizedSurveyBoardAnswers = {
  englishName: string;
  gradeLevel: string | undefined;
  phone: string | undefined;
  preferredContact: string;
  firstChoiceId: string;
  secondChoiceId: string | undefined;
  slotIds: readonly string[];
};

function readNormalizedSurveyBoardAnswers(row: {
  payload: unknown;
  currentPayload?: unknown;
}): NormalizedSurveyBoardAnswers {
  const src =
    row.currentPayload != null
      ? isPlainRecord(row.currentPayload)
        ? row.currentPayload
        : null
      : isPlainRecord(row.payload)
        ? row.payload
        : null;
  if (src) {
    const englishName = src.englishName;
    const firstChoiceId = src.firstChoiceId;
    const gradeLevel = src.gradeLevel;
    const phone = src.phone;
    const preferredContact = src.preferredContact;
    const secondChoiceId = src.secondChoiceId;
    const rawSlotIds = src.slotIds;
    if (
      typeof englishName === "string" &&
      typeof firstChoiceId === "string" &&
      firstChoiceId.length > 0 &&
      (gradeLevel === undefined || typeof gradeLevel === "string") &&
      (phone === undefined || typeof phone === "string") &&
      (preferredContact === undefined ||
        typeof preferredContact === "string") &&
      (secondChoiceId === undefined || typeof secondChoiceId === "string") &&
      (rawSlotIds === undefined ||
        (Array.isArray(rawSlotIds) &&
          rawSlotIds.every(
            (id): id is string => typeof id === "string" && id.length > 0,
          )))
    ) {
      const rawSecond = secondChoiceId?.trim();
      return {
        englishName: englishName.trim(),
        gradeLevel: gradeLevel?.trim(),
        phone: phone?.trim(),
        preferredContact: preferredContact?.trim() ?? "",
        firstChoiceId,
        secondChoiceId: rawSecond?.length ? rawSecond : undefined,
        slotIds: rawSlotIds ?? [],
      };
    }
  }
  const parsed = surveyInput.parse(currentStudentSignupPayload(row));
  return {
    englishName: parsed.englishName,
    gradeLevel: parsed.gradeLevel,
    phone: parsed.phone,
    preferredContact: parsed.preferredContact,
    firstChoiceId: parsed.firstChoiceId,
    secondChoiceId: parsed.secondChoiceId,
    slotIds: parsed.slotIds,
  };
}

/** Whitelist workflow data; token hashes and policy snapshots never enter management/client lists. */
export async function studentRequestRows(
  db: DomainDb,
  email?: string,
  userId?: string,
  includeStaffReview = false,
) {
  return inTransaction(
    db,
    async (tx) => {
      const term = await tx.term.findFirst({
        where: { active: true },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      });
      if (!term) return [];
      const owned = userId ? await ownedStudentIds(tx, userId) : null;
      if (owned?.length === 0) return [];

      const scoped = owned !== null || Boolean(email);
      const surveyWhere = {
        intakeTermId: term.id,
        ...(owned ? { tuteeId: { in: owned } } : email ? { email } : {}),
      };
      const tuteeWhere = {
        intakeTermId: term.id,
        ...(owned ? { id: { in: owned } } : email ? { email } : {}),
      };
      const surveyScalarSelect = {
        id: true,
        email: true,
        intakeTermId: true,
        tuteeId: true,
        state: true,
        submittedAt: true,
        priorityAt: true,
        confirmedAt: true,
        editedAt: true,
        currentVersion: true,
        firstAssignedAt: true,
        verificationDueAt: true,
        lastLinkSentAt: true,
        payload: true,
        currentPayload: true,
        invalidReason: true,
        invalidatedAt: true,
        invalidatedById: true,
        invalidatedByName: true,
        invalidityVersion: true,
      } as const;
      const reviewSelect = {
        id: true,
        kind: true,
        reason: true,
        state: true,
        createdAt: true,
        resolvedAt: true,
        pairingId: true,
        subjectId: true,
        reopenEligibleAt: true,
        reopenedAt: true,
      } as const;
      const appealSelect = {
        id: true,
        invalidityVersion: true,
        reason: true,
        state: true,
        createdAt: true,
      } as const;

      const canLoadFlatChildren =
        !scoped &&
        typeof tx.studentRequestReview?.findMany === "function" &&
        typeof tx.studentSignupAppeal?.findMany === "function";

      type ReviewRow = {
        id: string;
        kind: "STUDENT_ABORT" | "SCHEDULE_CONFLICT" | "SUBJECT_DROP";
        reason: string;
        state: "PENDING" | "APPROVED" | "DENIED" | "RECALLED" | "REINSTATED";
        createdAt: Date;
        resolvedAt: Date | null;
        pairingId: string | null;
        subjectId: string | null;
        reopenEligibleAt: Date | null;
        reopenedAt: Date | null;
      };
      type AppealRow = {
        id: string;
        invalidityVersion: number;
        reason: string;
        state: "PENDING" | "ACCEPTED" | "REJECTED";
        createdAt: Date;
      };
      type SurveyBoardRow = {
        id: string;
        email: string;
        intakeTermId: string;
        tuteeId: string | null;
        state:
          | "OPEN"
          | "RECALLED"
          | "DISQUALIFIED"
          | "ABORTED"
          | "INVALID_REJECTED";
        submittedAt: Date;
        priorityAt: Date | null;
        confirmedAt: Date | null;
        editedAt: Date | null;
        currentVersion: number;
        firstAssignedAt: Date | null;
        verificationDueAt: Date | null;
        lastLinkSentAt: Date | null;
        payload: unknown;
        currentPayload: unknown;
        invalidReason: string | null;
        invalidatedAt: Date | null;
        invalidatedById: string | null;
        invalidatedByName: string | null;
        invalidityVersion: number;
        reviews: ReviewRow[];
        signupAppeals: AppealRow[];
      };

      let rows: SurveyBoardRow[];
      let subjects: { id: string; name: string }[];
      let profiles: {
        id: string;
        user: { username: string | null } | null;
        availabilities: { slotId?: string; slot?: unknown }[];
      }[];
      let slots: Awaited<ReturnType<typeof tx.timeSlot.findMany>>;
      let signupSettingsBundle: Awaited<
        ReturnType<typeof getSignupSettingsBundle>
      >;
      let executionBySurveyId: Awaited<
        ReturnType<typeof studentRequestExecutionAssignmentsBatch>
      >;

      if (scoped) {
        // Scoped student/email reads short-circuit before loading catalog/settings
        // when the caller has no active-term survey (saves 7 SQL queries).
        rows = await tx.studentSurvey.findMany({
          where: surveyWhere,
          orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
          select: {
            ...surveyScalarSelect,
            reviews: { orderBy: { createdAt: "desc" }, select: reviewSelect },
            signupAppeals: {
              orderBy: { createdAt: "desc" },
              select: appealSelect,
            },
          },
        });
        if (rows.length === 0) return [];
        const openRows = rows.filter((row) => row.state === "OPEN");
        [subjects, profiles, slots, signupSettingsBundle, executionBySurveyId] =
          await Promise.all([
            tx.subject.findMany({ select: { id: true, name: true } }),
            tx.tutee.findMany({
              where: tuteeWhere,
              select: {
                id: true,
                user: { select: { username: true } },
                availabilities: { select: { slotId: true } },
              },
            }),
            tx.timeSlot.findMany({
              orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
            }),
            getSignupSettingsBundle(tx),
            studentRequestExecutionAssignmentsBatch(tx, openRows),
          ]);
      } else if (canLoadFlatChildren) {
        // Unscoped admin reads load reviews and appeals by intakeTermId in
        // parallel instead of nested 1,200-param IN includes on StudentSurvey.
        const [
          rawSurveys,
          allReviews,
          allAppeals,
          subjectRows,
          profileRows,
          slotRows,
          bundle,
        ] = await Promise.all([
          tx.studentSurvey.findMany({
            where: surveyWhere,
            orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
            select: surveyScalarSelect,
          }),
          tx.studentRequestReview.findMany({
            where: { survey: { intakeTermId: term.id } },
            orderBy: { createdAt: "desc" },
            select: { ...reviewSelect, surveyId: true },
          }),
          tx.studentSignupAppeal.findMany({
            where: { survey: { intakeTermId: term.id } },
            orderBy: { createdAt: "desc" },
            select: { ...appealSelect, surveyId: true },
          }),
          tx.subject.findMany({ select: { id: true, name: true } }),
          tx.tutee.findMany({
            where: tuteeWhere,
            select: {
              id: true,
              user: { select: { username: true } },
              availabilities: { select: { slotId: true } },
            },
          }),
          tx.timeSlot.findMany({
            orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
          }),
          getSignupSettingsBundle(tx),
        ]);
        const reviewsBySurvey = new Map<string, ReviewRow[]>();
        for (const review of allReviews) {
          if (!review.surveyId) continue;
          const { surveyId, ...rest } = review;
          const bucket = reviewsBySurvey.get(surveyId);
          if (bucket) bucket.push(rest);
          else reviewsBySurvey.set(surveyId, [rest]);
        }
        const appealsBySurvey = new Map<string, AppealRow[]>();
        for (const appeal of allAppeals) {
          const { surveyId, ...rest } = appeal;
          const bucket = appealsBySurvey.get(surveyId);
          if (bucket) bucket.push(rest);
          else appealsBySurvey.set(surveyId, [rest]);
        }
        rows = rawSurveys.map((row) => ({
          ...row,
          reviews: reviewsBySurvey.get(row.id) ?? [],
          signupAppeals: appealsBySurvey.get(row.id) ?? [],
        }));
        subjects = subjectRows;
        profiles = profileRows;
        slots = slotRows;
        signupSettingsBundle = bundle;
        const openRows = rows.filter((row) => row.state === "OPEN");
        executionBySurveyId = await studentRequestExecutionAssignmentsBatch(
          tx,
          openRows,
        );
      } else {
        const [surveyRows, subjectRows, profileRows, slotRows, bundle] =
          await Promise.all([
            tx.studentSurvey.findMany({
              where: surveyWhere,
              orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
              select: {
                ...surveyScalarSelect,
                reviews: {
                  orderBy: { createdAt: "desc" },
                  select: reviewSelect,
                },
                signupAppeals: {
                  orderBy: { createdAt: "desc" },
                  select: appealSelect,
                },
              },
            }),
            tx.subject.findMany({ select: { id: true, name: true } }),
            tx.tutee.findMany({
              where: tuteeWhere,
              select: {
                id: true,
                user: { select: { username: true } },
                availabilities: { select: { slotId: true } },
              },
            }),
            tx.timeSlot.findMany({
              orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
            }),
            getSignupSettingsBundle(tx),
          ]);
        rows = surveyRows;
        subjects = subjectRows;
        profiles = profileRows;
        slots = slotRows;
        signupSettingsBundle = bundle;
        const openRows = rows.filter((row) => row.state === "OPEN");
        executionBySurveyId = await studentRequestExecutionAssignmentsBatch(
          tx,
          openRows,
        );
      }

      const timingMeta: { subjectDropCooldownDays?: number } = {
        subjectDropCooldownDays: signupSettingsBundle.subjectDropCooldownDays,
      };
      const allPairingIdSet = new Set<string>();
      for (const row of rows) {
        for (const r of row.reviews) {
          if (r.pairingId) allPairingIdSet.add(r.pairingId);
        }
      }
      for (const assignments of executionBySurveyId.values()) {
        for (const assignment of assignments) {
          allPairingIdSet.add(assignment.pairingId);
        }
      }
      const allPairingIds = [...allPairingIdSet];
      const allPairings = allPairingIds.length
        ? await tx.pairing.findMany({
            where: { id: { in: allPairingIds } },
            include: {
              tutor: {
                select: {
                  englishName: true,
                  user: { select: { username: true } },
                },
              },
            },
          })
        : [];
      const profileById = new Map(profiles.map((p) => [p.id, p]));
      const subjectById = new Map(subjects.map((s) => [s.id, s]));
      const slotById = new Map(slots.map((s) => [s.id, s]));
      const pairingById = new Map(allPairings.map((p) => [p.id, p]));
      const checkMissingPhone = createMissingPhoneChecker(
        signupSettingsBundle.contactConfig,
      );

      const now = new Date();
      return rows.map((row) => {
        const input = readNormalizedSurveyBoardAnswers(row);
        const profile = row.tuteeId ? profileById.get(row.tuteeId) : undefined;
        const assignments = executionBySurveyId.get(row.id) ?? [];
        const assignedPairingIds = new Set(
          assignments.map((assignment) => assignment.pairingId),
        );
        const slotIdSet = profile ? null : new Set(input.slotIds);
        return {
          id: row.id,
          serverNow: now,
          ...requestInvalidity(row, includeStaffReview),
          invalidityVersion: row.invalidityVersion,
          canAppeal:
            !!row.invalidatedAt &&
            row.state === "OPEN" &&
            !isOverdueUnconfirmedSurvey(row, now) &&
            !row.signupAppeals.some(
              (a) => a.invalidityVersion === row.invalidityVersion,
            ),
          appeal: (() => {
            // A resolved acceptance remains visible after clearing increments the flag
            // version. Reflagged requests show only their new current appeal generation.
            const a = row.invalidatedAt
              ? row.signupAppeals.find(
                  (a) => a.invalidityVersion === row.invalidityVersion,
                )
              : row.signupAppeals[0];
            return a
              ? {
                  id: a.id,
                  reason: a.reason,
                  state: a.state,
                  createdAt: a.createdAt,
                }
              : null;
          })(),
          email: row.email,
          name: input.englishName,
          // Current rendering may use a linked handle without rewriting intake evidence.
          username: profile?.user?.username ?? null,
          gradeLevel: input.gradeLevel?.trim() ? input.gradeLevel.trim() : null,
          phone: input.phone?.trim() ? input.phone.trim() : null,
          contact: input.preferredContact,
          contactMissingPhone: checkMissingPhone(
            input.preferredContact,
            input.phone,
          ),
          tuteeId: row.tuteeId,
          submittedAt: row.submittedAt,
          priorityAt: row.priorityAt,
          state: row.state,
          confirmedAt: row.confirmedAt,
          editedAt: effectiveStudentSignupEditedAt(row),
          currentVersion: row.currentVersion,
          firstAssignedAt: row.firstAssignedAt,
          verificationDueAt: row.verificationDueAt,
          lastLinkSentAt: row.lastLinkSentAt,
          subjects: [
            input.firstChoiceId,
            ...(input.secondChoiceId ? [input.secondChoiceId] : []),
          ].map(
            (id) =>
              subjectById.get(id) ?? {
                id,
                name: "Unavailable / 已停用",
              },
          ),
          droppedSubjects: (() => {
            const choiceIds = new Set(
              [input.firstChoiceId, input.secondChoiceId].filter(
                (value): value is string =>
                  typeof value === "string" && value.length > 0,
              ),
            );
            const seen = new Set<string>();
            const list: Array<{
              reviewId: string;
              subjectId: string;
              subjectName: string;
              droppedAt: Date;
              reopenEligibleAt: Date | null;
            }> = [];
            for (const r of row.reviews) {
              if (!isActiveSubjectDrop(r) || !r.subjectId) continue;
              if (!choiceIds.has(r.subjectId) || seen.has(r.subjectId))
                continue;
              seen.add(r.subjectId);
              const matched = subjectById.get(r.subjectId);
              const pairing = r.pairingId
                ? pairingById.get(r.pairingId)
                : undefined;
              list.push({
                reviewId: r.id,
                subjectId: r.subjectId,
                subjectName:
                  matched?.name ?? pairing?.subject ?? "Unavailable / 已停用",
                droppedAt: r.resolvedAt ?? r.createdAt,
                reopenEligibleAt: r.reopenEligibleAt,
              });
            }
            return list;
          })(),
          slots: profile
            ? profile.availabilities.flatMap((a) => {
                const slot =
                  typeof a.slotId === "string"
                    ? slotById.get(a.slotId)
                    : (a.slot as (typeof slots)[number] | undefined);
                return slot ? [slot] : [];
              })
            : slots.filter((s) => slotIdSet!.has(s.id)),
          pairings: [...assignedPairingIds]
            .map((pairingId) => pairingById.get(pairingId))
            .filter(
              (p): p is (typeof allPairings)[number] => p !== undefined,
            ),
          ...timingMeta,
          reviews: row.reviews.map((r) => {
            const rawAssignment = r.pairingId
              ? pairingById.get(r.pairingId)
              : undefined;
            const assignment = rawAssignment
              ? {
                  id: rawAssignment.id,
                  subject: rawAssignment.subject,
                  tutor: { englishName: rawAssignment.tutor.englishName },
                }
              : null;
            const subject = r.subjectId
              ? (subjectById.get(r.subjectId) ?? null)
              : null;
            return {
              id: r.id,
              kind: r.kind,
              reason: r.reason,
              state: r.state,
              createdAt: r.createdAt,
              resolvedAt: r.resolvedAt,
              pairingId: r.pairingId,
              subjectId: r.subjectId,
              subjectName: subject?.name ?? assignment?.subject ?? null,
              reopenEligibleAt: r.reopenEligibleAt,
              reopenedAt: r.reopenedAt,
              assignment,
            };
          }),
        };
      });
    },
    { isolationLevel: "RepeatableRead" },
  );
}
