import { createHash } from "node:crypto";
import { Prisma } from "../../../generated/prisma";
import { academicSummary } from "~/lib/academics";
import {
  ACCOUNT_REQUIREMENTS_CATEGORY,
  ACCOUNT_REQUIREMENTS_EVENT,
  accountRequirementsDestination,
  applicableAccountReminderPolicies,
  currentAccountRequirementsWindow,
  isAccountRequirementsReminderDue,
  normalizeMissingPolicies,
  normalizeMissingProfileFields,
  parseAccountRequirementsContext,
  type AccountRequirementsContext,
} from "./account-requirements-reminder";
import { normalizeEmailLocale, type EmailLocale } from "~/lib/email-locale";
import { nameAccountType } from "~/lib/name-field-policy";
import { nameDraft, unsplitLegacyName } from "~/lib/person-name";
import type { PolicySlug } from "~/lib/policy-evidence";
import { portalAccess } from "~/lib/portal-access";
import {
  computeMissingProfileFields,
  type RequiredProfileField,
} from "~/lib/profile-completion";
import { db } from "~/server/db";
import {
  findAccountPolicy,
  publishedPolicy,
} from "~/server/policy-acceptance";
import { getFeatures } from "~/server/program/features";
import { getNameFieldPolicy } from "~/server/program/name-fields";
import {
  admitRecoveryGenericDelivery,
  finishRecoveryGenericDelivery,
} from "~/server/recovery/delivery-effects";
import type { DomainDb } from "~/server/transactions";
import {
  baseReminderIdentityGuard,
  runBoundedReminderAdmission,
  type ReminderAdmissionOutcome,
} from "./reminder-admission";
import { upsertReminderDeliveries } from "./reminder-outbox";
import { lockSharedReminderAccountPrefix } from "./reminder-source-locks";

const PAGE_SIZE = 100;

const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Deterministic per-week, per-user deduplication key stored in
 * `EmailDelivery.reminderKey @unique`. Guarantees at most one reminder per active
 * member each Monday across concurrent workers, retries, and primary-email changes.
 */
export function accountRequirementsReminderKey(
  weekDate: string,
  userId: string,
): string {
  return hash(["account_requirements", weekDate, userId]);
}

const candidateUserSelect = {
  id: true,
  email: true,
  emailLocale: true,
  emailVerifiedAt: true,
  mustChangePassword: true,
  role: true,
  username: true,
  name: true,
  firstName: true,
  lastName: true,
  preferredName: true,
  legacyName: true,
  alternativeNames: true,
  suspendedAt: true,
  mergedIntoId: true,
  recoveryVoidedAt: true,
  tuteeMember: true,
  studentId: true,
  tutorId: true,
  tutorAccessRevoked: true,
  crewStatus: true,
  emails: {
    select: {
      email: true,
      verifiedAt: true,
    },
  },
  schoolDeparture: {
    select: {
      reason: true,
      observerRevoked: true,
      tutorDerived: true,
    },
  },
  academicProfile: true,
  tutor: {
    select: {
      id: true,
      status: true,
      preferredAssignedBlocks: true,
      workloadPreferenceVersion: true,
      availabilities: {
        where: { slot: { active: true } },
        select: { slotId: true },
      },
    },
  },
  student: {
    select: {
      id: true,
      status: true,
    },
  },
} satisfies Prisma.UserSelect;

type CandidateUser = Prisma.UserGetPayload<{
  select: typeof candidateUserSelect;
}>;

type PublishedPolicyMap = Record<
  PolicySlug,
  Awaited<ReturnType<typeof publishedPolicy>>
>;

type SharedEvaluationContext = {
  currentSchoolYear: string | null;
  namePolicy: Awaited<ReturnType<typeof getNameFieldPolicy>>;
  activeTimeSlotCount: number;
  crewEnabled: boolean;
  publishedPolicies: PublishedPolicyMap;
};

export type EvaluatedAccountRequirements = {
  userId: string;
  recipient: string;
  locale: EmailLocale;
  destination: "/dashboard" | "/student" | "/patrol" | "/my-account";
  missingFields: RequiredProfileField[];
  missingPolicies: PolicySlug[];
  fingerprint: string;
};

async function loadSharedEvaluationContext(
  client: DomainDb,
): Promise<SharedEvaluationContext> {
  const [term, namePolicy, activeTimeSlotCount, features, tuteePolicy, tutorPolicy] =
    await Promise.all([
      client.term.findFirst({
        where: { active: true },
        orderBy: { createdAt: "desc" },
        select: { schoolYear: true },
      }),
      getNameFieldPolicy(client),
      client.timeSlot.count({ where: { active: true } }),
      getFeatures(client),
      publishedPolicy(client, "tutee-policy"),
      publishedPolicy(client, "tutor-policy"),
    ]);

  return {
    currentSchoolYear: term?.schoolYear ?? null,
    namePolicy,
    activeTimeSlotCount,
    crewEnabled: features.CREW,
    publishedPolicies: {
      "tutee-policy": tuteePolicy,
      "tutor-policy": tutorPolicy,
    },
  };
}

/**
 * Determine which candidate user IDs currently hold active tutee participation
 * via either `User.studentId` or `StudentProfileOwnership`.
 *
 * A `Tutee` counts as active if `status === "ACTIVE"`, OR if `status === "PENDING"`
 * without a recorded decline/invalidity (and for survey-backed signups, an `OPEN`
 * confirmed survey). `INACTIVE` tutees from prior quarters, withdrawals, recalls,
 * or removals never qualify.
 */
async function resolveActiveTuteeUserIds(
  client: DomainDb,
  users: readonly Pick<CandidateUser, "id" | "studentId" | "student">[],
): Promise<Set<string>> {
  const activeUsers = new Set<string>();
  if (!users.length) return activeUsers;

  const userIds = users.map((user) => user.id);
  const ownerships = await client.studentProfileOwnership.findMany({
    where: { userId: { in: userIds } },
    select: { userId: true, tuteeId: true },
  });

  const ownedTuteeIds = [
    ...new Set(ownerships.map((entry) => entry.tuteeId)),
  ];
  const ownedTutees = ownedTuteeIds.length
    ? await client.tutee.findMany({
        where: {
          id: { in: ownedTuteeIds },
          status: { in: ["ACTIVE", "PENDING"] },
        },
        select: { id: true, status: true },
      })
    : [];
  const tuteeStatusById = new Map<string, string>(
    ownedTutees.map((row) => [row.id, row.status]),
  );

  for (const user of users) {
    if (user.student?.status === "ACTIVE") {
      activeUsers.add(user.id);
    }
    if (user.student) {
      tuteeStatusById.set(user.student.id, user.student.status);
    }
  }

  for (const entry of ownerships) {
    if (tuteeStatusById.get(entry.tuteeId) === "ACTIVE") {
      activeUsers.add(entry.userId);
    }
  }

  // Only inspect PENDING tutees for users not already confirmed ACTIVE.
  const pendingByUser = new Map<string, Set<string>>();
  const allPendingTuteeIds = new Set<string>();
  for (const user of users) {
    if (activeUsers.has(user.id)) continue;
    if (user.student?.status === "PENDING") {
      allPendingTuteeIds.add(user.student.id);
      let set = pendingByUser.get(user.id);
      if (!set) {
        set = new Set();
        pendingByUser.set(user.id, set);
      }
      set.add(user.student.id);
    }
  }
  for (const entry of ownerships) {
    if (activeUsers.has(entry.userId)) continue;
    if (tuteeStatusById.get(entry.tuteeId) === "PENDING") {
      allPendingTuteeIds.add(entry.tuteeId);
      let set = pendingByUser.get(entry.userId);
      if (!set) {
        set = new Set();
        pendingByUser.set(entry.userId, set);
      }
      set.add(entry.tuteeId);
    }
  }

  if (allPendingTuteeIds.size === 0) return activeUsers;

  const pendingIds = [...allPendingTuteeIds];
  const [declines, invalidities, surveys] = await Promise.all([
    client.legacySignupDecline.findMany({
      where: { tuteeId: { in: pendingIds } },
      select: { tuteeId: true },
    }),
    client.tuteeRequestInvalidity.findMany({
      where: { tuteeId: { in: pendingIds }, invalidatedAt: { not: null } },
      select: { tuteeId: true },
    }),
    client.studentSurvey.findMany({
      where: { tuteeId: { in: pendingIds } },
      select: {
        tuteeId: true,
        state: true,
        confirmedAt: true,
        invalidatedAt: true,
      },
    }),
  ]);

  const declinedIds = new Set(declines.map((row) => row.tuteeId));
  const invalidatedIds = new Set(invalidities.map((row) => row.tuteeId));
  const surveyByTuteeId = new Map(
    surveys
      .filter((row): row is typeof row & { tuteeId: string } =>
        typeof row.tuteeId === "string",
      )
      .map((row) => [row.tuteeId, row]),
  );

  for (const [userId, tuteeIds] of pendingByUser) {
    for (const tuteeId of tuteeIds) {
      if (declinedIds.has(tuteeId) || invalidatedIds.has(tuteeId)) continue;
      const survey = surveyByTuteeId.get(tuteeId);
      if (survey) {
        if (
          survey.state === "OPEN" &&
          survey.confirmedAt !== null &&
          survey.invalidatedAt === null
        ) {
          activeUsers.add(userId);
          break;
        }
      } else {
        activeUsers.add(userId);
        break;
      }
    }
  }

  return activeUsers;
}

async function evaluateCandidateUser(
  client: DomainDb,
  user: CandidateUser,
  isActiveTutee: boolean,
  shared: SharedEvaluationContext,
  weekDate: string,
): Promise<EvaluatedAccountRequirements | null> {
  if (
    user.suspendedAt ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    user.mustChangePassword ||
    !user.emailVerifiedAt ||
    !portalAccess(user).canParticipate
  ) {
    return null;
  }

  const verifiedPrimary = user.emails.find(
    (address) => address.email === user.email && address.verifiedAt !== null,
  );
  if (!verifiedPrimary) return null;

  const isActiveTutor = Boolean(
    user.tutor && !user.tutorAccessRevoked && user.tutor.status === "ACTIVE",
  );
  const isActiveCrew = Boolean(
    shared.crewEnabled && user.crewStatus === "ACTIVE",
  );

  if (!isActiveTutor && !isActiveTutee && !isActiveCrew) {
    return null;
  }

  const rolePolicy =
    shared.namePolicy.policies[nameAccountType(user.role, "TUTOR")];
  const academic = academicSummary(
    user.academicProfile,
    shared.currentSchoolYear,
  );
  const names = nameDraft(user);
  const legacyName = unsplitLegacyName(user);
  const selectedActiveSlotCount = isActiveTutor
    ? (user.tutor?.availabilities.length ?? 0)
    : 0;

  const missingFields = normalizeMissingProfileFields(
    computeMissingProfileFields({
      role: user.role,
      username: user.username,
      names,
      legacyName,
      nameFieldPolicy: rolePolicy,
      academic,
      currentSchoolYear: shared.currentSchoolYear,
      isActiveTutor,
      activeTimeSlotCount: shared.activeTimeSlotCount,
      selectedActiveSlotCount,
      preferredAssignedBlocks: user.tutor?.preferredAssignedBlocks ?? null,
      workloadPreferenceVersion: user.tutor?.workloadPreferenceVersion ?? 0,
    }),
  );

  const applicablePolicies = applicableAccountReminderPolicies({
    studentId: user.studentId,
    tutorId: user.tutorId,
    tuteeMember: user.tuteeMember,
    tutorAccessRevoked: user.tutorAccessRevoked,
    isActiveTutee,
  });

  const missingPolicyList: PolicySlug[] = [];
  for (const slug of applicablePolicies) {
    const current = shared.publishedPolicies[slug];
    if (!current) continue;
    const accepted = await findAccountPolicy(
      client,
      user.id,
      slug,
      current.revision,
    );
    if (!accepted) {
      missingPolicyList.push(slug);
    }
  }
  const missingPolicies = normalizeMissingPolicies(missingPolicyList);

  if (missingFields.length === 0 && missingPolicies.length === 0) {
    return null;
  }

  const destination = accountRequirementsDestination({
    isActiveTutor,
    isActiveTutee,
    isActiveCrew,
    studentId: user.studentId,
    tuteeMember: user.tuteeMember,
    missingPolicies,
  });

  return {
    userId: user.id,
    recipient: verifiedPrimary.email,
    locale: normalizeEmailLocale(user.emailLocale),
    destination,
    missingFields,
    missingPolicies,
    fingerprint: hash([
      "account_requirements",
      weekDate,
      user.id,
      verifiedPrimary.email,
      destination,
      missingFields,
      missingPolicies,
    ]),
  };
}

/**
 * Evaluate live required account information and published policy confirmations
 * for a single active member (used during pre-SMTP admission revalidation).
 */
export async function evaluateAccountRequirementsForUser(
  client: DomainDb,
  userId: string,
  weekDate: string,
): Promise<EvaluatedAccountRequirements | null> {
  const [user, shared] = await Promise.all([
    client.user.findUnique({
      where: { id: userId },
      select: candidateUserSelect,
    }),
    loadSharedEvaluationContext(client),
  ]);
  if (!user) return null;
  const activeTuteeUsers = await resolveActiveTuteeUserIds(client, [user]);
  return evaluateCandidateUser(
    client,
    user,
    activeTuteeUsers.has(user.id),
    shared,
    weekDate,
  );
}

/**
 * Sweep active tutors, tutees, and crew members every Monday at 12:00 PM
 * (within the bounded 60-minute program-local window) and enqueue at most one
 * `EmailDelivery` per member per week for accounts with missing required
 * information or missing published policy confirmations.
 */
export async function queueAccountRequirementsReminders(
  client: DomainDb = db,
  now = new Date(),
  options?: { shouldStop?: () => boolean },
): Promise<number> {
  if (options?.shouldStop?.()) return 0;
  const settings = await client.programSettings.findUnique({
    where: { id: "program" },
  });
  if (!settings?.emailNotificationsEnabled) return 0;

  const window = currentAccountRequirementsWindow(now, settings.timeZone);
  if (!window) return 0;

  // Defensive guard for minimal unit-test stubs that do not expose full models.
  if (typeof client.user?.findMany !== "function") return 0;
  if (options?.shouldStop?.()) return 0;

  const shared = await loadSharedEvaluationContext(client);
  const useCursorSql =
    typeof (client as { $queryRaw?: unknown }).$queryRaw === "function";

  let cursor: string | undefined;
  let queued = 0;

  do {
    if (options?.shouldStop?.()) break;
    let users: CandidateUser[];
    let nextCursor: string | undefined;

    if (useCursorSql) {
      const cursorClause = cursor
        ? Prisma.sql`AND u.id > ${cursor}`
        : Prisma.empty;
      const crewClause = shared.crewEnabled
        ? Prisma.sql`OR u."crewStatus" = 'ACTIVE'`
        : Prisma.empty;
      const pageIds = await client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT u.id
        FROM "User" u
        WHERE u."suspendedAt" IS NULL
          AND u."mergedIntoId" IS NULL
          AND u."recoveryVoidedAt" IS NULL
          AND u."mustChangePassword" = false
          AND u."emailVerifiedAt" IS NOT NULL
          AND u.role <> 'VIEWER'
          AND NOT EXISTS (
            SELECT 1 FROM "SchoolDeparture" sd
            WHERE sd."userId" = u.id AND sd.reason IS NOT NULL
          )
          AND (
            (
              u."tutorAccessRevoked" = false
              AND u."tutorId" IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM "Tutor" tu
                WHERE tu.id = u."tutorId" AND tu.status = 'ACTIVE'
              )
            )
            OR (
              u."studentId" IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM "Tutee" st
                WHERE st.id = u."studentId" AND st.status IN ('ACTIVE', 'PENDING')
              )
            )
            ${crewClause}
            OR EXISTS (
              SELECT 1 FROM "StudentProfileOwnership" o
              JOIN "Tutee" t ON t.id = o."tuteeId"
              WHERE o."userId" = u.id AND t.status IN ('ACTIVE', 'PENDING')
            )
          )
          ${cursorClause}
        ORDER BY u.id ASC
        LIMIT ${PAGE_SIZE}
      `);
      if (!pageIds.length) break;
      nextCursor =
        pageIds.length === PAGE_SIZE ? pageIds.at(-1)!.id : undefined;
      if (options?.shouldStop?.()) break;
      users = await client.user.findMany({
        where: { id: { in: pageIds.map((row) => row.id) } },
        select: candidateUserSelect,
        orderBy: { id: "asc" },
      });
    } else {
      users = await client.user.findMany({
        where: {
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          mustChangePassword: false,
          emailVerifiedAt: { not: null },
          role: { not: "VIEWER" },
          OR: [
            { schoolDeparture: null },
            { schoolDeparture: { reason: null } },
          ],
        },
        select: candidateUserSelect,
        orderBy: { id: "asc" },
        take: PAGE_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      nextCursor = users.length === PAGE_SIZE ? users.at(-1)!.id : undefined;
    }

    if (!users.length) {
      cursor = nextCursor;
      continue;
    }

    const activeTuteeUsers = await resolveActiveTuteeUserIds(client, users);
    const pageDeliveries: Array<{
      userId: string;
      recipient: string;
      category: typeof ACCOUNT_REQUIREMENTS_CATEGORY;
      preferenceTopic: null;
      event: typeof ACCOUNT_REQUIREMENTS_EVENT;
      context: AccountRequirementsContext;
      reminderKey: string;
      destination: "/dashboard" | "/student" | "/patrol" | "/my-account";
      availableAt: Date;
    }> = [];

    for (const user of users) {
      if (options?.shouldStop?.()) break;
      const evaluated = await evaluateCandidateUser(
        client,
        user,
        activeTuteeUsers.has(user.id),
        shared,
        window.weekDate,
      );
      if (!evaluated) continue;

      const context: AccountRequirementsContext = {
        kind: "account_requirements",
        weekDate: window.weekDate,
        scheduledAt: window.scheduledAt.toISOString(),
        timeZone: window.timeZone,
        missingFields: evaluated.missingFields,
        missingPolicies: evaluated.missingPolicies,
        fingerprint: evaluated.fingerprint,
      };
      pageDeliveries.push({
        userId: evaluated.userId,
        recipient: evaluated.recipient,
        category: ACCOUNT_REQUIREMENTS_CATEGORY,
        preferenceTopic: null,
        event: ACCOUNT_REQUIREMENTS_EVENT,
        context,
        reminderKey: accountRequirementsReminderKey(
          window.weekDate,
          evaluated.userId,
        ),
        destination: evaluated.destination,
        availableAt: now,
      });
    }

    if (options?.shouldStop?.()) break;
    if (pageDeliveries.length > 0) {
      const { created } = await upsertReminderDeliveries(client, {
        policy: "accountRequirements",
        deliveries: pageDeliveries,
        now,
      });
      queued += created;
    }

    cursor = nextCursor;
  } while (cursor);

  return queued;
}

export type AccountRequirementsAdmissionOutcome = ReminderAdmissionOutcome;

export type AdmittedAccountRequirementsDelivery = {
  attemptId: string;
  recipient: string;
  createdAt: Date;
  timeZone: string;
  evaluation: EvaluatedAccountRequirements;
};

/**
 * Revalidate active membership, missing required fields, missing published policies,
 * verified primary email, global email switch, and Monday 12:00–13:00 delivery window
 * immediately before SMTP transport under non-blocking canonical locks.
 *
 * Contention with a concurrent account/policy/refresh writer defers delivery by 30s
 * without spending an SMTP attempt. Already-completed accounts are atomically SKIPPED.
 */
export async function admitAccountRequirementsDelivery(
  database: DomainDb,
  id: string,
  leaseUntil: Date,
  priorAttemptId: string | null,
  outcome?: AccountRequirementsAdmissionOutcome,
  now = new Date(),
): Promise<AdmittedAccountRequirementsDelivery | null> {
  return runBoundedReminderAdmission(
    database,
    {
      id,
      leaseUntil,
      priorAttemptId,
      savepoint: "account_requirements_admission_scope",
      outcome,
    },
    async (tx) => {
      let prepared = false;
      let admittedEvaluation: EvaluatedAccountRequirements | null = null;
      let admittedMeta: {
        recipient: string;
        createdAt: Date;
        timeZone: string;
      } | null = null;

      const admitted = await admitRecoveryGenericDelivery(
        tx,
        id,
        leaseUntil,
        priorAttemptId,
        {
          ...baseReminderIdentityGuard,
          async withheld(client, row) {
            const isWithheld = await baseReminderIdentityGuard.withheld(
              client,
              row,
            );
            if (isWithheld && outcome) outcome.terminal = true;
            return isWithheld;
          },
          async prepare(client, deliveryId) {
            const row = await client.emailDelivery.findUnique({
              where: { id: deliveryId },
            });
            if (
              row?.status !== "PENDING" ||
              row.attemptStartedAt ||
              row.category !== ACCOUNT_REQUIREMENTS_CATEGORY ||
              row.leaseUntil?.getTime() !== leaseUntil.getTime() ||
              row.attemptId !== priorAttemptId ||
              !row.userId
            ) {
              return;
            }
            // Canonical lock order: program:period -> identity:username-namespace
            // -> email-notifications-setting -> ProgramSettings -> ProgramFeature
            // -> User -> AccountEmail -> SchoolDeparture -> Tutor -> EmailDelivery.
            // Shared protocol/row locks fail fast against any concurrent writer
            // while allowing parallel PROGRAM-lane deliveries for distinct users.
            await lockSharedReminderAccountPrefix(client, row.userId, "CREW");
            prepared = true;
          },
          async eligible(client, row) {
            if (!prepared || !row.userId) {
              if (outcome) outcome.terminal = true;
              return false;
            }
            const context = parseAccountRequirementsContext(row.context);
            if (
              !context ||
              row.event !== ACCOUNT_REQUIREMENTS_EVENT ||
              row.reminderKey !==
                accountRequirementsReminderKey(context.weekDate, row.userId) ||
              !isAccountRequirementsReminderDue(
                new Date(context.scheduledAt),
                now,
              )
            ) {
              if (outcome) outcome.terminal = true;
              return false;
            }
            const settings = await client.programSettings.findUnique({
              where: { id: "program" },
              select: { emailNotificationsEnabled: true, timeZone: true },
            });
            if (
              !settings?.emailNotificationsEnabled ||
              settings.timeZone !== context.timeZone
            ) {
              if (outcome) outcome.terminal = true;
              return false;
            }
            const evaluated = await evaluateAccountRequirementsForUser(
              client,
              row.userId,
              context.weekDate,
            );
            if (evaluated?.recipient !== row.recipient) {
              if (outcome) outcome.terminal = true;
              return false;
            }
            admittedEvaluation = evaluated;
            admittedMeta = {
              recipient: row.recipient,
              createdAt: row.createdAt,
              timeZone: context.timeZone,
            };
            return true;
          },
        },
        outcome,
      );

      if (
        !admitted ||
        admitted.independent ||
        !admittedEvaluation ||
        !admittedMeta
      ) {
        return null;
      }
      const evaluation: EvaluatedAccountRequirements = admittedEvaluation;
      const meta: {
        recipient: string;
        createdAt: Date;
        timeZone: string;
      } = admittedMeta;
      return {
        attemptId: admitted.attemptId,
        recipient: meta.recipient,
        createdAt: meta.createdAt,
        timeZone: meta.timeZone,
        evaluation,
      };
    },
  );
}

/** Record exact SMTP outcome for an admitted weekly account-requirements reminder. */
export async function finishAccountRequirementsDelivery(
  database: DomainDb,
  id: string,
  attemptId: string,
  accepted: boolean,
) {
  return finishRecoveryGenericDelivery(
    database,
    id,
    attemptId,
    accepted,
    baseReminderIdentityGuard,
  );
}
