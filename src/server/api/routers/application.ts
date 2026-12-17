import { emailLocaleFromHeaders } from "~/lib/email-locale";
import { notificationInAppEvent } from "~/lib/notification-details";
import { optionalPersonNameFields, fullPersonName } from "~/lib/person-name";
import {
  configuredNewNames,
  configuredLegacyIntakeName,
} from "~/server/program/name-fields";
import { lockUsernameNamespace } from "~/server/auth/username";
import { assertPrimaryName } from "~/server/program/profile-policy";
import { recruitmentStatus } from "~/lib/recruitment";
import { getRecruitment } from "~/server/program/recruitment";
import { readPublicSignupTransition } from "~/server/program/public-signup-transition";
import { lockCatalogue } from "~/server/qualifications";
import {
  ACTIVE_COURSE_SUBJECT_WHERE,
  courseChoices,
} from "~/server/course-choices";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import {
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
} from "~/server/api/trpc";
import { lockAccountProfile } from "~/server/account-profile";
import {
  canonicalAccountDisplayName,
  resolveSignedInAccountPrefills,
  resolveSignedInSignupAccount,
  signedInAccountIdentityFields,
} from "~/server/auth/signed-in-signup";
import { ownedStudentIds } from "~/server/student-ownership";
import { requireSchoolParticipation } from "~/server/school-departure";
import { currentPolicy, publicSignupPolicy } from "~/server/policy-acceptance";
import { getSignupSettings } from "~/server/program/signup-fields";
import {
  fieldMissing,
  subjectFieldKey,
  normalizeTutorSubject,
  missingTutorSubject,
} from "~/lib/signup-fields";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { notifyAdmins } from "~/server/notifications/create";
import { acceptPublicApplication } from "~/server/public-application-intake";
import { normalizeEmailLocale } from "~/lib/email-locale";

const tutorSubjectsInput = z
  .array(
    z.object({
      subjectId: z.string(),
      // Took the class — class grade, only meaningful when taken.
      taken: z.boolean().optional(),
      grade: z.string().trim().max(20).optional(),
      // Has an AP score — the score, only meaningful when hasApScore.
      hasApScore: z.boolean().optional(),
      apScore: z.string().trim().max(20).optional(),
      // Self-studied — how they qualify, only meaningful when selfStudied.
      selfStudied: z.boolean().optional(),
      selfStudyNote: z.string().trim().max(500).optional(),
    }),
  )
  .min(1, "Pick at least one subject")
  .max(3, "At most three subjects");

async function findPendingInitialTutorApplication(
  db: DomainDb,
  verifiedEmails: readonly string[],
) {
  if (verifiedEmails.length === 0) return null;
  return db.tutorApplication.findFirst({
    where: {
      OR: verifiedEmails.map((address) => ({
        email: { equals: address, mode: "insensitive" as const },
      })),
      type: "INITIAL",
      status: { in: ["PENDING", "INTERVIEW"] },
      invalidatedAt: null,
    },
    select: { id: true },
  });
}

async function validateTutorApplicationAnswers(
  tx: TransactionDb,
  input: {
    policyRevision: string;
    preferredContact: string;
    subjects: z.infer<typeof tutorSubjectsInput>;
  },
) {
  if (recruitmentStatus(await getRecruitment(tx, "tutor")) !== "open")
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Tutor recruitment is currently closed. You can still preview the form.",
    });
  await lockEntity(tx, "signup-fields");
  await lockEntity(tx, "policy:tutor-policy");
  const fields = (await getSignupSettings(tx)).tutor;
  const policy = await currentPolicy(tx, "tutor-policy");
  if (
    !policy.documents
      .find((document) => document.locale === "en")
      ?.body.trim()
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "The team must publish the tutor policy before signup opens.",
    });
  if (policy.revision !== input.policyRevision)
    throw new TRPCError({
      code: "CONFLICT",
      message: "The policy changed. Reload and accept the current policy.",
    });
  if (fieldMissing(fields, "preferredContact", input.preferredContact))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Tell us how to reach you. Reload the form if settings changed.",
    });
  // Preserve selection positions until required/hidden additional choices have been checked.
  for (let i = 0; i < 3; i++)
    if (
      fieldMissing(
        fields,
        subjectFieldKey(i),
        input.subjects[i]?.subjectId,
      )
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Complete required subject selections. Reload the form if settings changed.",
      });
  const subjects = input.subjects.filter(
    (row, i) => fields[subjectFieldKey(i)] !== "hidden" && row.subjectId,
  );
  const subjectIds = subjects.map((c) => c.subjectId);
  if (new Set(subjectIds).size !== subjectIds.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Duplicate subject selected.",
    });
  }

  // Serialize catalogue edits with validating and storing stable subject IDs.
  await lockCatalogue(tx);
  const valid = await tx.subject.findMany({
    where: { id: { in: subjectIds }, ...ACTIVE_COURSE_SUBJECT_WHERE },
    select: { id: true, level: { select: { apScored: true } } },
  });
  if (valid.length !== subjectIds.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Invalid subject selection.",
    });
  }
  // A subject can carry an AP score only if its level is flagged apScored.
  const apEligibleById = new Map(
    valid.map((c) => [c.id, c.level?.apScored ?? false]),
  );

  const normalized = subjects.map((row) => {
    const isAp = apEligibleById.get(row.subjectId) === true;
    const value = normalizeTutorSubject(row, fields, isAp);
    if (missingTutorSubject(value, fields, isAp).length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Complete required qualification answers. Reload the form if settings changed.",
      });
    return value;
  });

  return { fields, policy, apEligibleById, normalized };
}

/**
 * Public tutor-application intake. Submitting does NOT create a login — it records an
 * application for the admin team to review and assign interviewers to. Subject choices come
 * from the admin-managed catalog.
 */
export const applicationRouter = createTRPCRouter({
  /** Active subjects for the application's subject pickers (with their level). */
  options: publicProcedure.query(async ({ ctx }) => {
    const [settings, subjects, transition, resolvedAccount] = await Promise.all(
      [
        getSignupSettings(ctx.db),
        courseChoices(ctx.db, ACTIVE_COURSE_SUBJECT_WHERE),
        readPublicSignupTransition(ctx.db, "tutor"),
        ctx.session?.user.id
          ? resolveSignedInSignupAccount(ctx.db, ctx.session.user.id)
          : Promise.resolve(null),
      ],
    );
    let signedInAccount:
      | { ready: false; needsOnboarding: true }
      | {
          ready: true;
          needsOnboarding: false;
          name: string;
          firstName: string | null;
          lastName: string | null;
          preferredName: string | null;
          alternativeNames: string | null;
          legacyName: string | null;
          email: string;
          role: string;
          preferredContact: string | null;
          tutorId: string | null;
          tutorStatus: string | null;
          tutorAccessRevoked: boolean;
          hasPendingApplication: boolean;
        }
      | null = null;
    if (resolvedAccount) {
      if (!resolvedAccount.ready) {
        signedInAccount = { ready: false, needsOnboarding: true };
      } else {
        const { user, verifiedEmails } = resolvedAccount;
        const [pending, owned] = await Promise.all([
          findPendingInitialTutorApplication(ctx.db, verifiedEmails),
          ownedStudentIds(ctx.db, user.id),
        ]);
        const prefills = await resolveSignedInAccountPrefills(
          ctx.db,
          user,
          verifiedEmails,
          owned,
        );
        signedInAccount = {
          ready: true,
          needsOnboarding: false,
          ...signedInAccountIdentityFields(user),
          role: user.role,
          preferredContact: prefills.preferredContact,
          tutorId: user.tutorId,
          tutorStatus: user.tutor?.status ?? null,
          tutorAccessRevoked: user.tutorAccessRevoked,
          hasPendingApplication: Boolean(pending),
        };
      }
    }
    return {
      fields: settings.tutor,
      subjects: subjects.map(({ id, name, level }) => ({
        id,
        name,
        level: level ? { name: level.name, apScored: level.apScored } : null,
      })),
      recruitment: {
        enabled: transition.current?.window.enabled ?? false,
        opensAt: transition.current?.window.opensAt ?? null,
        closesAt: transition.current?.window.closesAt ?? null,
        previewUrl: transition.current?.window.previewUrl ?? null,
        serverNow: transition.serverNow,
      },
      transition,
      signedInAccount,
    };
  }),

  /**
   * The tutor policy/handbook (admin-editable) shown in the application agreement modal, in the
   * requested UI locale. Falls back to the English version when that language isn't translated.
   */
  policy: publicProcedure
    .input(z.object({ locale: z.string().optional() }).optional())
    .query(async ({ ctx, input }) => {
      return publicSignupPolicy(ctx.db, "tutor-policy", input?.locale);
    }),

  submit: publicProcedure
    .input(
      z.object({
        ...optionalPersonNameFields,
        name: z.string().trim().max(200),
        email: z.string().trim().email().max(254),
        agreed: z.literal(true),
        policyRevision: z.string().min(1),
        preferredContact: z.string().trim().max(200).default(""),
        subjects: tutorSubjectsInput,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await inTransaction(ctx.db, async (tx) => {
        // Serialize schedule edits and period refresh with accepting an application.
        // Refresh can graduate tutors, so it and signup take period before identity locks.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const { fields, policy, apEligibleById, normalized } =
          await validateTutorApplicationAnswers(tx, input);
        await acceptPublicApplication(
          tx,
          { kind: "tutor", email: input.email, headers: ctx.headers },
          async (email) => {
            await lockUsernameNamespace(tx);
            if (
              input.firstName !== undefined ||
              input.lastName !== undefined ||
              input.preferredName !== undefined
            ) {
              const names = await configuredNewNames(tx, input, "TUTOR");
              input = {
                ...input,
                ...names,
                preferredName: names.preferredName ?? undefined,
                alternativeNames: names.alternativeNames ?? undefined,
                name: fullPersonName(names),
              };
            } else
              input = {
                ...input,
                name: await configuredLegacyIntakeName(tx, input.name, "TUTOR"),
              };
            // Check current policy only for a new record; historical retries stay idempotent.
            await assertPrimaryName(tx, input.name);
            const created = await tx.tutorApplication.create({
              data: {
                firstName: input.firstName,
                lastName: input.lastName,
                preferredName: input.preferredName,
                alternativeNames: input.alternativeNames,
                name: input.name,
                email,
                emailLocale: emailLocaleFromHeaders(ctx.headers),
                preferredContact:
                  fields.preferredContact === "hidden"
                    ? null
                    : input.preferredContact || null,
                policyRevision: policy.revision,
                policySnapshot: policy.documents,
                policyAcceptedAt: new Date(),
                status: "PENDING",
                subjectIntents: {
                  create: normalized.map((c) => {
                    // AP score only applies to subjects whose level is AP-scored.
                    const apEligible = apEligibleById.get(c.subjectId) === true;
                    const hasApScore = apEligible && (c.hasApScore ?? false);
                    const selfStudyNote =
                      c.selfStudied && c.selfStudyNote?.trim()
                        ? c.selfStudyNote.trim()
                        : null;
                    return {
                      subjectId: c.subjectId,
                      taken: c.taken ?? false,
                      grade: c.taken && c.grade?.trim() ? c.grade.trim() : null,
                      hasApScore,
                      apScore:
                        hasApScore && c.apScore?.trim()
                          ? c.apScore.trim()
                          : null,
                      selfStudied: c.selfStudied ?? false,
                      selfStudyNote,
                    };
                  }),
                },
              },
            });
            // Only an accepted distinct application fans out; the write and in-app notices are atomic.
            await notifyAdmins(
              {
                ...notificationInAppEvent(
                  "tutor_application_pending",
                  undefined,
                  {
                    en: `${input.name} applied to tutor.`,
                    zh: `${input.name} 申请成为辅导伙伴。`,
                  },
                ),
                title: "New tutor application",
                body: `${input.name} applied to tutor.`,
                link: `/admin/applications#application-${created.id}`,
              },
              undefined,
              tx,
            );
          },
        );
      });

      return { ok: true };
    }),

  /** Signed-in verified accounts apply using their canonical account email and name. */
  submitSignedIn: protectedProcedure
    .input(
      z.object({
        agreed: z.literal(true),
        policyRevision: z.string().min(1),
        preferredContact: z.string().trim().max(200).default(""),
        subjects: tutorSubjectsInput,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await lockAccountProfile(tx, ctx.session.user.id);

        const resolved = await resolveSignedInSignupAccount(
          tx,
          ctx.session.user.id,
        );
        if (!resolved) throw new TRPCError({ code: "FORBIDDEN" });
        if (!resolved.ready) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "EMAIL_VERIFICATION_REQUIRED",
          });
        }
        const { user, verifiedEmails } = resolved;
        await requireSchoolParticipation(tx, user.id);

        if (user.tutorId && user.tutorAccessRevoked) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "Tutoring access is currently restricted. Ask Head to review your account.",
          });
        }
        if (user.tutorId && user.tutor?.status === "ACTIVE") {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "You are already an active tutor. Request additional subjects from your dashboard.",
          });
        }

        const { fields, policy, apEligibleById, normalized } =
          await validateTutorApplicationAnswers(tx, input);

        // Lock and deduplicate across all verified addresses (including secondary emails)
        // in deterministic order so an existing PENDING/INTERVIEW initial application on
        // another verified address cannot be shadowed by a duplicate submission.
        const sortedVerifiedEmails = [...verifiedEmails].sort();
        for (const address of sortedVerifiedEmails) {
          await lockEntity(tx, `public-application:tutor:${address}`);
        }
        const existingPending = await findPendingInitialTutorApplication(
          tx,
          sortedVerifiedEmails,
        );
        if (existingPending) return;

        const displayName = canonicalAccountDisplayName(user);
        const canonicalEmail = user.email.trim().toLowerCase();
        await acceptPublicApplication(
          tx,
          { kind: "tutor", email: canonicalEmail, headers: ctx.headers },
          async (email) => {
            await lockUsernameNamespace(tx);
            // Existing verified accounts keep their canonical name (grandfathered).
            await assertPrimaryName(
              tx,
              user.name ?? displayName,
              user.name ?? displayName,
            );
            const created = await tx.tutorApplication.create({
              data: {
                firstName: user.firstName,
                lastName: user.lastName,
                preferredName: user.preferredName,
                alternativeNames: user.alternativeNames,
                name: displayName,
                email,
                emailLocale: normalizeEmailLocale(user.emailLocale),
                preferredContact:
                  fields.preferredContact === "hidden"
                    ? null
                    : input.preferredContact || null,
                policyRevision: policy.revision,
                policySnapshot: policy.documents,
                policyAcceptedAt: new Date(),
                status: "PENDING",
                subjectIntents: {
                  create: normalized.map((c) => {
                    const apEligible = apEligibleById.get(c.subjectId) === true;
                    const hasApScore = apEligible && (c.hasApScore ?? false);
                    const selfStudyNote =
                      c.selfStudied && c.selfStudyNote?.trim()
                        ? c.selfStudyNote.trim()
                        : null;
                    return {
                      subjectId: c.subjectId,
                      taken: c.taken ?? false,
                      grade:
                        c.taken && c.grade?.trim() ? c.grade.trim() : null,
                      hasApScore,
                      apScore:
                        hasApScore && c.apScore?.trim()
                          ? c.apScore.trim()
                          : null,
                      selfStudied: c.selfStudied ?? false,
                      selfStudyNote,
                    };
                  }),
                },
              },
            });
            await notifyAdmins(
              {
                ...notificationInAppEvent(
                  "tutor_application_pending",
                  undefined,
                  {
                    en: `${displayName} applied to tutor.`,
                    zh: `${displayName} 申请成为辅导伙伴。`,
                  },
                ),
                title: "New tutor application",
                body: `${displayName} applied to tutor.`,
                link: `/admin/applications#application-${created.id}`,
              },
              undefined,
              tx,
            );
          },
        );
      });

      return { ok: true };
    }),
});
