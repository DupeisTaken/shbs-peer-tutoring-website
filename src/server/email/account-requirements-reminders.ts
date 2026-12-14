import { createHash } from "node:crypto";
import type { Prisma } from "../../../generated/prisma";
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
} from "~/lib/account-requirements-reminder";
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
  type RecoveryGenericDeliveryGuard,
} from "~/server/recovery/delivery-effects";
import {
  inTransaction,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import {
  isReminderSourceBusy,
  ReminderSourceBusy,
} from "./reminder-source-locks";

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
): Promise<number> {
  const settings = await client.programSettings.findUnique({
    where: { id: "program" },
  });
  if (!settings?.emailNotificationsEnabled) return 0;

  const window = currentAccountRequirementsWindow(now, settings.timeZone);
  if (!window) return 0;

  // Defensive guard for minimal unit-test stubs that do not expose full models.
  if (typeof client.user?.findMany !== "function") return 0;

  const shared = await loadSharedEvaluationContext(client);
  const activeOrPendingTutees = await client.tutee.findMany({
    where: { status: { in: ["ACTIVE", "PENDING"] } },
    select: { id: true },
  });
  const activeOrPendingTuteeIds = activeOrPendingTutees.map((row) => row.id);
  const ownedActiveRows = activeOrPendingTuteeIds.length
    ? await client.studentProfileOwnership.findMany({
        where: { tuteeId: { in: activeOrPendingTuteeIds } },
        select: { userId: true },
      })
    : [];
  const ownedCandidateUserIds = [
    ...new Set(ownedActiveRows.map((row) => row.userId)),
  ];

  const membershipFilter: Prisma.UserWhereInput[] = [
    { tutorAccessRevoked: false, tutor: { status: "ACTIVE" } },
    { student: { status: { in: ["ACTIVE", "PENDING"] } } },
  ];
  if (shared.crewEnabled) {
    membershipFilter.push({ crewStatus: "ACTIVE" });
  }
  if (ownedCandidateUserIds.length > 0) {
    membershipFilter.push({ id: { in: ownedCandidateUserIds } });
  }

  let cursor: string | undefined;
  let queued = 0;

  do {
    const users = await client.user.findMany({
      where: {
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        mustChangePassword: false,
        emailVerifiedAt: { not: null },
        role: { not: "VIEWER" },
        OR: [{ schoolDeparture: null }, { schoolDeparture: { reason: null } }],
        AND: [{ OR: membershipFilter }],
      },
      select: candidateUserSelect,
      orderBy: { id: "asc" },
      take: PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

    if (!users.length) break;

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

    if (pageDeliveries.length > 0) {
      const createdCount = (
        await client.emailDelivery.createMany({
          data: pageDeliveries,
          skipDuplicates: true,
        })
      ).count;
      queued += createdCount;

      if (createdCount < pageDeliveries.length) {
        // Refresh only unsent, unleased PENDING snapshots whose missing items changed
        // within the Monday window; never mutate SENT, SKIPPED, FAILED, or leased rows.
        let toRefresh = pageDeliveries;
        if (typeof client.emailDelivery.findMany === "function") {
          const existingPending = await client.emailDelivery.findMany({
            where: {
              reminderKey: {
                in: pageDeliveries.map((delivery) => delivery.reminderKey),
              },
              status: "PENDING",
              leaseUntil: null,
              attemptStartedAt: null,
            },
            select: { reminderKey: true, context: true },
          });
          const staleKeys = new Set<string>();
          const desiredByKey = new Map(
            pageDeliveries.map((delivery) => [
              delivery.reminderKey,
              delivery.context.fingerprint,
            ]),
          );
          for (const row of existingPending) {
            if (!row.reminderKey) continue;
            const parsed = parseAccountRequirementsContext(row.context);
            if (parsed?.fingerprint !== desiredByKey.get(row.reminderKey)) {
              staleKeys.add(row.reminderKey);
            }
          }
          toRefresh = staleKeys.size
            ? pageDeliveries.filter((delivery) =>
                staleKeys.has(delivery.reminderKey),
              )
            : [];
        }
        for (const delivery of toRefresh) {
          await client.emailDelivery.updateMany({
            where: {
              reminderKey: delivery.reminderKey,
              status: "PENDING",
              leaseUntil: null,
              attemptStartedAt: null,
            },
            data: {
              recipient: delivery.recipient,
              context: delivery.context,
              destination: delivery.destination,
              availableAt: now,
            },
          });
        }
      }
    }

    cursor = users.length === PAGE_SIZE ? users.at(-1)!.id : undefined;
  } while (cursor);

  return queued;
}

/**
 * Acquire a shared non-blocking transaction advisory lock on a protocol key.
 * All domain writers acquire exclusive locks on these keys, so a shared try-lock
 * still fails fast (and defers 30s) on any active writer while allowing parallel
 * PROGRAM-lane workers to admit reminders for distinct users concurrently.
 */
async function trySharedProtocol(tx: TransactionDb, key: string) {
  const [result] = await tx.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) AS locked`;
  if (!result?.locked) throw new ReminderSourceBusy();
}

const accountRequirementsIdentityGuard: RecoveryGenericDeliveryGuard = {
  async lock(tx) {
    await tx.$executeRaw`LOCK TABLE "RetiredHistoryOwnership", "HistoryRowOwnership" IN SHARE MODE`;
  },
  async withheld(tx, row) {
    if (!row.userId) return true;
    const account = await tx.user.findUnique({
      where: { id: row.userId },
      select: {
        mergedIntoId: true,
        recoveryVoidedAt: true,
        suspendedAt: true,
      },
    });
    if (
      !account ||
      account.mergedIntoId ||
      account.recoveryVoidedAt ||
      account.suspendedAt
    ) {
      return true;
    }
    const decision = await tx.historyRowOwnership.findUnique({
      where: { entity_recordId: { entity: "EmailDelivery", recordId: row.id } },
    });
    return Boolean(decision && decision.readerUserId !== row.userId);
  },
};

export type AccountRequirementsAdmissionOutcome = {
  terminal?: boolean;
  deferred?: boolean;
};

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
  return inTransaction(database, async (tx) => {
    await tx.$executeRaw`SAVEPOINT account_requirements_admission_scope`;
    try {
      const [previous] = await tx.$queryRaw<Array<{ timeout: string }>>`
        SELECT current_setting('lock_timeout') AS timeout`;
      await tx.$executeRaw`SET LOCAL lock_timeout = '250ms'`;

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
          ...accountRequirementsIdentityGuard,
          async withheld(client, row) {
            const isWithheld = await accountRequirementsIdentityGuard.withheld(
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
            await trySharedProtocol(client, "program:period");
            await trySharedProtocol(client, "identity:username-namespace");
            await trySharedProtocol(client, "email-notifications-setting");
            await client.$queryRaw`SELECT id FROM "ProgramSettings" WHERE id='program' FOR SHARE NOWAIT`;
            await client.$queryRaw`SELECT key FROM "ProgramFeature" WHERE key = 'CREW' FOR SHARE NOWAIT`;
            await client.$queryRaw`SELECT id FROM "User" WHERE id=${row.userId} FOR SHARE NOWAIT`;
            await client.$queryRaw`SELECT email FROM "AccountEmail" WHERE "userId"=${row.userId} ORDER BY email FOR SHARE NOWAIT`;
            await client.$queryRaw`SELECT "userId" FROM "SchoolDeparture" WHERE "userId"=${row.userId} FOR SHARE NOWAIT`;
            const account = await client.user.findUnique({
              where: { id: row.userId },
              select: { tutorId: true },
            });
            if (account?.tutorId) {
              await client.$queryRaw`SELECT id FROM "Tutor" WHERE id=${account.tutorId} FOR SHARE NOWAIT`;
            }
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
      );

      await tx.$queryRaw`SELECT set_config('lock_timeout', ${previous?.timeout ?? "0"}, true)`;
      await tx.$executeRaw`RELEASE SAVEPOINT account_requirements_admission_scope`;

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
    } catch (error) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT account_requirements_admission_scope`;
      await tx.$executeRaw`RELEASE SAVEPOINT account_requirements_admission_scope`;
      if (!isReminderSourceBusy(error)) throw error;
      if (outcome) outcome.deferred = true;
      await tx.emailDelivery.updateMany({
        where: {
          id,
          status: "PENDING",
          leaseUntil,
          attemptId: priorAttemptId,
          attemptStartedAt: null,
        },
        data: {
          leaseUntil: null,
          availableAt: new Date(Date.now() + 30_000),
        },
      });
      return null;
    }
  });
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
    accountRequirementsIdentityGuard,
  );
}
