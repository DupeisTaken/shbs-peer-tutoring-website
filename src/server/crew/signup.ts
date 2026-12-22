import { notificationInAppEvent } from "~/lib/notification-details";
import { timingSafeEqual } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { Prisma, type CrewSignupVerification } from "../../../generated/prisma";
import { optionalPersonNameFields, fullPersonName } from "~/lib/person-name";
import { portalAccess } from "~/lib/portal-access";
import {
  configuredNewNames,
  configuredLegacyIntakeName,
} from "~/server/program/name-fields";
import { recordAudit } from "~/server/audit/log";
import { lockAccountProfile } from "~/server/account-profile";
import {
  canonicalAccountDisplayName,
  resolveSignedInAccountPrefills,
  resolveSignedInSignupAccount,
  signedInAccountIdentityFields,
} from "~/server/auth/signed-in-signup";
import { ownedStudentIds } from "~/server/student-ownership";
import { requireSchoolParticipation } from "~/server/school-departure";
import {
  deliverAccountInvitation,
  invitationEmailOwner,
} from "~/server/auth/account-invitations";
import {
  deliverRegistrationCodeEmail,
  hashCode,
  freshEmailCode,
  issueRegistrationCode,
  registrationCompletionProof,
  MAX_CODE_ATTEMPTS,
} from "~/server/auth/registration";
import { lockUsernameNamespace } from "~/server/auth/username";
import { emailSender, isEmailDeliveryAvailable } from "~/server/email/sender";
import { codeEmailCopy } from "~/server/email/direct-email-copy";
import {
  emailText,
  normalizeEmailLocale,
  type EmailLocale,
} from "~/lib/email-locale";
import {
  managementReviewSourceLink,
  notifyAdmins,
} from "~/server/notifications/create";
import { getFeatures } from "~/server/program/features";
import {
  assertOfferedGrade,
  assertPrimaryName,
} from "~/server/program/profile-policy";
import { acceptPublicApplication } from "~/server/public-application-intake";
import {
  inTransaction,
  safeErrorMeta,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";

export const CREW_CODE_TTL_MINUTES = 15;
const MAX_ATTEMPTS = 6;
const invalid = () =>
  new TRPCError({ code: "BAD_REQUEST", message: "SIGNUP_CREW_INVALID" });

export const signedInCrewApplicationInput = z.object({
  gradeLevel: z.number().int().min(1).max(12).nullable().optional(),
  preferredContact: z.string().trim().max(200).optional(),
  message: z.string().trim().max(1000).optional(),
});

export const crewApplicationInput = z.object({
  ...optionalPersonNameFields,
  name: z.string().trim().max(200),
  email: z.string().trim().email().max(254),
  gradeLevel: z.number().int().min(1).max(12).nullable().optional(),
  preferredContact: z.string().trim().max(200).optional(),
  message: z.string().trim().max(1000).optional(),
});
type ApplicationInput = z.infer<typeof crewApplicationInput>;
type Receipt = Awaited<ReturnType<typeof deliverAccountInvitation>>;
export type CrewApplicationResult = {
  status: "PENDING" | "REJECTED" | "ACCEPTED" | "NOT_FOUND";
  statusProof: string;
  invitationState?: "AVAILABLE" | "USED" | "EXPIRED" | "UNAVAILABLE";
  invitation?: Receipt;
};

const normalizedEmail = (email: string) => email.trim().toLowerCase();
/** Optional application text stores whitespace-only answers as absent values. */
function optionalText(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : null;
}
async function assertEnabled(client: DomainDb) {
  if (!(await getFeatures(client)).CREW)
    throw new TRPCError({ code: "FORBIDDEN", message: "CREW_DISABLED" });
}
function statusProof(row: CrewSignupVerification) {
  if (!row.verifiedAt) throw invalid();
  // Binding the exact application prevents proof for an earlier/no application from
  // locating a subsequently submitted record, even when the email is unchanged.
  return registrationCompletionProof(
    "crew",
    `${row.id}:${row.applicationId ?? "none"}`,
    row.codeHash,
    row.verifiedAt,
  );
}
function equal(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Both new and returning applicants receive the same mailbox response. Drafts and
 * challenge replacements roll back on failed delivery; existing staff envelopes are
 * not changed until the replacement challenge has actually been verified. */
export async function stageCrewVerification(
  client: DomainDb,
  emailInput: string,
  draft?: ApplicationInput,
  resend = false,
  pageLocale: EmailLocale = "en",
) {
  if (!isEmailDeliveryAvailable("SECURITY"))
    throw new TRPCError({
      code: "SERVICE_UNAVAILABLE",
      message: "SIGNUP_MAIL_FAILED",
    });
  const email = normalizedEmail(emailInput);
  // Commit the staged challenge and release lockUsernameNamespace BEFORE SMTP I/O
  // so public mail delivery never holds the global username-namespace lock.
  const staged = await inTransaction(client, async (tx) => {
    await lockUsernameNamespace(tx);
    await assertEnabled(tx);
    const prior = await tx.crewSignupVerification.findUnique({
      where: { email },
    });
    const owner = await invitationEmailOwner(tx, email);
    let stagedDraft =
      draft ??
      (resend && prior?.draft
        ? crewApplicationInput.parse(prior.draft)
        : undefined);
    const application =
      resend && prior
        ? prior.applicationId
          ? await tx.crewApplication.findUnique({
              where: { id: prior.applicationId },
              select: { id: true, emailLocale: true },
            })
          : null
        : await tx.crewApplication.findFirst({
            where: {
              email: { equals: email, mode: "insensitive" },
              ...(draft ? { status: "PENDING" as const } : {}),
            },
            orderBy: { createdAt: draft ? "asc" : "desc" },
            select: { id: true, emailLocale: true },
          });
    const locale = normalizeEmailLocale(
      owner?.emailLocale ??
        prior?.emailLocale ??
        application?.emailLocale ??
        pageLocale,
    );
    if (stagedDraft && !application) {
      if (
        !resend &&
        (stagedDraft.firstName !== undefined ||
          stagedDraft.lastName !== undefined ||
          stagedDraft.preferredName !== undefined)
      ) {
        const names = await configuredNewNames(tx, stagedDraft, "CREW");
        stagedDraft = {
          ...stagedDraft,
          ...names,
          preferredName: names.preferredName ?? undefined,
          alternativeNames: names.alternativeNames ?? undefined,
          name: fullPersonName(names),
        };
      } else if (!resend)
        stagedDraft = {
          ...stagedDraft,
          name: await configuredLegacyIntakeName(tx, stagedDraft.name, "CREW"),
        };
      await assertPrimaryName(tx, stagedDraft.name);
      await assertOfferedGrade(tx, stagedDraft.gradeLevel);
    }
    const keys = application
      ? await tx.registrationCode.findMany({
          where: { crewApplicationId: application.id, code: { not: null } },
          select: { code: true },
        })
      : [];
    const code = freshEmailCode([
      prior?.codeHash,
      ...keys.map((key) => (key.code ? hashCode(key.code) : null)),
    ]);
    const codeHash = hashCode(code);
    const data = {
      emailLocale: locale,
      applicationId: application?.id ?? null,
      draft:
        stagedDraft && !application
          ? (JSON.parse(
              JSON.stringify(crewApplicationInput.parse(stagedDraft)),
            ) as Prisma.InputJsonValue)
          : Prisma.DbNull,
      codeHash,
      codeExpiresAt: new Date(Date.now() + CREW_CODE_TTL_MINUTES * 60_000),
      verifiedAt: null,
      attempts: 0,
    };
    await tx.crewSignupVerification.upsert({
      where: { email },
      create: { email, ...data },
      update: data,
    });
    // Bound cleanup never removes durable applications or a current live challenge.
    await tx.$executeRaw`DELETE FROM "CrewSignupVerification" WHERE id IN (
      SELECT id FROM "CrewSignupVerification" WHERE "codeExpiresAt" < ${new Date(Date.now() - 7 * 24 * 60 * 60_000)}
      LIMIT 100 FOR UPDATE SKIP LOCKED
    )`;
    return { locale, code, codeHash, prior };
  });

  try {
    await emailSender.send({
      category: "SECURITY",
      signup: true,
      to: email,
      ...codeEmailCopy({
        locale: staged.locale,
        preview: emailText(staged.locale, {
          en: `Enter this 4-digit code within ${CREW_CODE_TTL_MINUTES} minutes to verify your crew application.`,
          zh: `请在 ${CREW_CODE_TTL_MINUTES} 分钟内输入 4 位验证码以验证巡查队申请。`,
        }),
        subject: emailText(staged.locale, {
          en: "Verify Crew Application",
          zh: "验证巡查队申请",
        }),
        code: staged.code,
        eyebrow: emailText(staged.locale, {
          en: "EMAIL VERIFICATION",
          zh: "邮箱验证",
        }),
        body: emailText(staged.locale, {
          en: `Enter this 4-digit code to submit your crew application for review. It expires in ${CREW_CODE_TTL_MINUTES} minutes.\n\nDidn't apply? Ignore this email.`,
          zh: `输入此 4 位验证码以提交你的巡查队申请等待审核，${CREW_CODE_TTL_MINUTES} 分钟内有效。\n\n如非本人申请，忽略此邮件即可。`,
        }),
      }),
    });
  } catch (deliveryError) {
    // Compensate only if our exact staged challenge is still current so a concurrent
    // newer resend or verification is never overwritten.
    try {
      await inTransaction(client, async (tx) => {
        await tx.$queryRaw`SELECT id FROM "CrewSignupVerification" WHERE email = ${email} FOR UPDATE`;
        const current = await tx.crewSignupVerification.findUnique({
          where: { email },
        });
        if (current?.codeHash !== staged.codeHash) return;
        if (staged.prior) {
          await tx.crewSignupVerification.update({
            where: { email },
            data: {
              emailLocale: staged.prior.emailLocale,
              applicationId: staged.prior.applicationId,
              draft:
                staged.prior.draft === null
                  ? Prisma.DbNull
                  : (staged.prior.draft as Prisma.InputJsonValue),
              codeHash: staged.prior.codeHash,
              codeExpiresAt: staged.prior.codeExpiresAt,
              verifiedAt: staged.prior.verifiedAt,
              attempts: staged.prior.attempts,
            },
          });
        } else {
          await tx.crewSignupVerification.delete({ where: { email } });
        }
      });
    } catch (cleanupError) {
      console.error(
        "[crew-signup] failed to revert staged verification after delivery failure",
        safeErrorMeta(cleanupError),
      );
    }
    throw deliveryError;
  }
  return { ok: true as const };
}

/** A verified draft joins the original idempotent intake transaction. Name/grade
 * policy is rechecked only for a new durable application; retries preserve the
 * existing answers, priority and one admin notification. */
export async function verifyCrewApplication(
  client: DomainDb,
  input: { email: string; code: string },
  headers: Headers,
) {
  const result = await inTransaction(client, async (tx) => {
    await lockUsernameNamespace(tx);
    await assertEnabled(tx);
    const email = normalizedEmail(input.email);
    await tx.$queryRaw`SELECT id FROM "CrewSignupVerification" WHERE email = ${email} FOR UPDATE`;
    let row = await tx.crewSignupVerification.findUnique({ where: { email } });
    if (!row || row.codeExpiresAt <= new Date() || row.attempts >= MAX_ATTEMPTS)
      return null;
    if (!equal(hashCode(input.code), row.codeHash)) {
      await tx.crewSignupVerification.update({
        where: { id: row.id },
        data: { attempts: { increment: 1 } },
      });
      return null;
    }
    const draft = row.draft ? crewApplicationInput.parse(row.draft) : null;
    if (draft && !row.applicationId) {
      await acceptPublicApplication(
        tx,
        { kind: "crew", email, headers },
        async (acceptedEmail) => {
          await assertPrimaryName(tx, draft.name);
          await assertOfferedGrade(tx, draft.gradeLevel);
          const application = await tx.crewApplication.create({
            data: {
              ...draft,
              email: acceptedEmail,
              emailLocale: row!.emailLocale,
              gradeLevel: draft.gradeLevel ?? null,
              preferredContact: optionalText(draft.preferredContact),
              message: optionalText(draft.message),
            },
          });
          // A proved public application has no authenticated account actor.
          // Its safe creation receipt commits with intake, capacity and proof;
          // audit failure must preserve the unverified draft for an explicit retry.
          await recordAudit(
            {
              userName: "System",
              action: "Received verified crew application",
              entity: "CrewApplication",
              entityId: application.id,
              operation: "crew.verifyApplication",
              before: {},
              after: application,
            },
            tx,
          );
          await notifyAdmins(
            {
              ...notificationInAppEvent("crew_application_pending", undefined, {
                en: `${draft.name} applied to join the crew.`,
                zh: `${draft.name} 申请加入巡查队。`,
              }),
              title: "New crew application awaiting management review",
              body: `${draft.name} applied to join the crew.`,
              link: managementReviewSourceLink(
                "CrewApplication",
                application.id,
              ),
            },
            undefined,
            tx,
          );
        },
      );
      const application = await tx.crewApplication.findFirstOrThrow({
        where: {
          email: { equals: email, mode: "insensitive" },
          status: "PENDING",
        },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      });
      row = await tx.crewSignupVerification.update({
        where: { id: row.id },
        data: { applicationId: application.id, draft: Prisma.DbNull },
      });
    }
    // First verification starts a fresh review window so verifying near code expiry
    // does not leave only seconds on the resulting invitation; retries never re-extend it.
    const verifiedAt = row.verifiedAt ?? new Date();
    row = await tx.crewSignupVerification.update({
      where: { id: row.id },
      data: {
        verifiedAt,
        draft: Prisma.DbNull,
        ...(!row.verifiedAt
          ? {
              codeExpiresAt: new Date(
                +verifiedAt + CREW_CODE_TTL_MINUTES * 60_000,
              ),
            }
          : {}),
      },
    });
    return applicationStatus(tx, row);
  });
  // Wrong guesses commit their attempt count before the public error is thrown.
  if (!result) throw invalid();
  return result;
}

/** Explicit, mailbox-proved refresh may recover/mint a receipt, so this is used
 * only by a mutation. Email alone never returns application status or its code. */
export async function crewApplicationStatus(
  client: DomainDb,
  input: { email: string; statusProof: string },
) {
  return inTransaction(client, async (tx) => {
    await lockUsernameNamespace(tx);
    await assertEnabled(tx);
    const row = await tx.crewSignupVerification.findUnique({
      where: { email: normalizedEmail(input.email) },
    });
    if (
      !row?.verifiedAt ||
      row.codeExpiresAt <= new Date() ||
      row.attempts >= MAX_ATTEMPTS ||
      !equal(input.statusProof, statusProof(row))
    )
      throw invalid();
    return applicationStatus(tx, row);
  });
}

async function applicationStatus(
  tx: TransactionDb,
  verification: CrewSignupVerification,
): Promise<CrewApplicationResult> {
  const proof = statusProof(verification);
  const application = verification.applicationId
    ? await tx.crewApplication.findUnique({
        where: { id: verification.applicationId },
      })
    : null;
  if (!application || normalizedEmail(application.email) !== verification.email)
    return { status: "NOT_FOUND", statusProof: proof };
  if (application.status !== "ACCEPTED")
    return { status: application.status, statusProof: proof };
  const result = { status: "ACCEPTED" as const, statusProof: proof };
  const active = await tx.registrationCode.findFirst({
    where: {
      crewApplicationId: application.id,
      kind: "CREW",
      usedAt: null,
      expiresAt: { gt: new Date() },
      attempts: { lt: MAX_CODE_ATTEMPTS },
    },
    orderBy: { createdAt: "desc" },
  });
  const candidate =
    active ??
    (await tx.registrationCode.findFirst({
      where: { crewApplicationId: application.id, kind: "CREW" },
      orderBy: { createdAt: "desc" },
    }));
  if (!candidate) return { ...result, invitationState: "UNAVAILABLE" };
  await tx.$queryRaw`SELECT id FROM "RegistrationCode" WHERE id = ${candidate.id} FOR UPDATE`;
  // A legacy OTP writer/attempt counter can touch this row without the namespace
  // fence. Always re-read after its row lock rather than overwriting a stale grant.
  const grant = await tx.registrationCode.findUnique({
    where: { id: candidate.id },
  });
  if (
    !grant ||
    normalizedEmail(grant.email ?? "") !== verification.email ||
    grant.crewApplicationId !== application.id ||
    grant.kind !== "CREW"
  )
    return { ...result, invitationState: "UNAVAILABLE" };
  if (grant.usedAt) return { ...result, invitationState: "USED" };
  if (grant.expiresAt <= new Date())
    return { ...result, invitationState: "EXPIRED" };
  if (grant.attempts >= MAX_CODE_ATTEMPTS)
    return { ...result, invitationState: "UNAVAILABLE" };
  // Proof comes from the actual emailed crew challenge. Merely sending another
  // challenge leaves outstanding staff/mail envelopes untouched until verification.
  await tx.registrationCode.update({
    where: { id: grant.id },
    data: {
      pendingEmail: verification.email,
      emailCodeHash: verification.codeHash,
      emailCodeExpiresAt: new Date(
        Math.min(+grant.expiresAt, +verification.codeExpiresAt),
      ),
      emailVerifiedAt: verification.verifiedAt,
      ...(grant.emailCodeHash !== verification.codeHash
        ? { emailCodeAttempts: 0 }
        : {}),
    },
  });
  const invitation = await deliverAccountInvitation(tx, {
    display: true,
    kind: "CREW",
    email: verification.email,
    sourceKey: `crew:${application.id}:${grant.id}:${verification.codeHash}:${verification.verifiedAt!.toISOString()}`,
    source: { type: "staff", id: grant.id, challenge: verification.codeHash },
  });
  return { ...result, invitationState: "AVAILABLE", invitation };
}

/** Decisions, durable code issuance and audit commit together. All crew decision,
 * revoke, status and redemption paths acquire the invitation namespace first;
 * this prevents opposing application/code row locks from deadlocking. */
export async function decideCrewApplication(
  client: DomainDb,
  input: {
    applicationId: string;
    action: "ACCEPT" | "REJECT";
    comment?: string;
  },
  actor: { id: string; name: string | null },
) {
  const outcome = await inTransaction(client, async (tx) => {
    await lockUsernameNamespace(tx);
    await assertEnabled(tx);
    // Leadership transfer has its own lock, so hold this actor row through the
    // decision rather than assuming the invitation namespace freezes staff authority.
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`;
    const currentActor = await tx.user.findUnique({ where: { id: actor.id } });
    if (
      !currentActor ||
      !["ADMIN", "HEAD"].includes(currentActor.role) ||
      currentActor.suspendedAt ||
      currentActor.mergedIntoId ||
      currentActor.recoveryVoidedAt
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only Admin or Head may decide crew participation.",
      });
    await tx.$queryRaw`SELECT id FROM "CrewApplication" WHERE id = ${input.applicationId} FOR UPDATE`;
    const application = await tx.crewApplication.findUniqueOrThrow({
      where: { id: input.applicationId },
    });
    if (application.status !== "PENDING")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This application is already decided.",
      });
    const issued =
      input.action === "ACCEPT"
        ? await issueRegistrationCode(
            {
              email: application.email,
              kind: "CREW",
              crewApplicationId: application.id,
              label: `${application.name} (crew)`,
              issuedById: actor.id,
              issuedByName: actor.name,
              skipLock: true,
            },
            tx,
          )
        : null;
    const decided = await tx.crewApplication.update({
      where: { id: application.id },
      data: {
        status: input.action === "ACCEPT" ? "ACCEPTED" : "REJECTED",
        decisionComment: optionalText(input.comment),
        decidedByName: actor.name,
        decidedAt: new Date(),
      },
    });
    await recordAudit(
      {
        userId: actor.id,
        userName: actor.name,
        action: `${input.action === "ACCEPT" ? "Accepted" : "Rejected"} crew application from ${application.name}`,
        entity: "CrewApplication",
        entityId: application.id,
        operation: "admin.decideCrewApplication",
        role: currentActor.role,
        // Store the saved decision only; mailbox proofs and the invitation code
        // remain outside historical review evidence.
        before: application,
        after: decided,
      },
      tx,
    );
    return {
      ok: true,
      code: issued?.code ?? null,
      emailInvite: issued
        ? {
            email: application.email,
            code: issued.code,
            expiresAt: issued.expiresAt,
            locale: normalizeEmailLocale(application.emailLocale),
          }
        : null,
    };
  });
  if (outcome.emailInvite) {
    await deliverRegistrationCodeEmail(
      { ...outcome.emailInvite, kind: "CREW" },
      client,
    );
  }
  return { ok: outcome.ok, code: outcome.code };
}

/**
 * Signed-in verified accounts submit Crew applications directly under their canonical
 * identity without entering an email address, solving CAPTCHA, or verifying a mailbox code.
 */
export async function submitSignedInCrewApplication(
  client: DomainDb,
  userId: string,
  rawInput: z.infer<typeof signedInCrewApplicationInput>,
) {
  const input = signedInCrewApplicationInput.parse(rawInput);
  return inTransaction(client, async (tx) => {
    await lockUsernameNamespace(tx);
    await assertEnabled(tx);
    await lockAccountProfile(tx, userId);

    const resolved = await resolveSignedInSignupAccount(tx, userId);
    if (!resolved) throw new TRPCError({ code: "FORBIDDEN" });
    if (!resolved.ready) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "EMAIL_VERIFICATION_REQUIRED",
      });
    }
    const { user, verifiedEmails } = resolved;
    await requireSchoolParticipation(tx, user.id);

    if (user.crewStatus === "ACTIVE") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "You are already an active Crew member.",
      });
    }
    if (user.crewStatus === "OPTED_OUT") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Request Crew reentry from your account.",
      });
    }
    if (user.crewStatus === "INACTIVE") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Ask Head to review suspended participation.",
      });
    }

    // Match claimSignedInCrewInvitation's latest ACCEPTED application lookup so we
    // block reapplication if and only if an active claimable CREW invitation exists.
    const latestAccepted = await tx.crewApplication.findFirst({
      where: {
        OR: verifiedEmails.map((address) => ({
          email: { equals: address, mode: "insensitive" as const },
        })),
        status: "ACCEPTED",
      },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (latestAccepted) {
      const now = new Date();
      const activeInvitation = await tx.registrationCode.findFirst({
        where: {
          crewApplicationId: latestAccepted.id,
          kind: "CREW",
          usedAt: null,
          expiresAt: { gt: now },
          attempts: { lt: MAX_CODE_ATTEMPTS },
          OR: [
            { email: null },
            ...verifiedEmails.map((address) => ({
              email: { equals: address, mode: "insensitive" as const },
            })),
          ],
        },
        select: { id: true },
      });
      if (activeInvitation) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Your Crew application is already approved. Refresh to activate your Crew access.",
        });
      }
    }

    await assertOfferedGrade(tx, input.gradeLevel);

    const existing = await tx.crewApplication.findFirst({
      where: {
        OR: verifiedEmails.map((address) => ({
          email: { equals: address, mode: "insensitive" as const },
        })),
        status: "PENDING",
      },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (existing) {
      return {
        ok: true as const,
        status: "PENDING" as const,
        applicationId: existing.id,
        alreadyPending: true,
      };
    }

    const displayName = canonicalAccountDisplayName(user);
    const canonicalEmail = user.email.trim().toLowerCase();
    const application = await tx.crewApplication.create({
      data: {
        firstName: user.firstName,
        lastName: user.lastName,
        preferredName: user.preferredName,
        alternativeNames: user.alternativeNames,
        name: displayName,
        email: canonicalEmail,
        emailLocale: normalizeEmailLocale(user.emailLocale),
        gradeLevel: input.gradeLevel ?? null,
        preferredContact: optionalText(input.preferredContact),
        message: optionalText(input.message),
      },
    });
    await recordAudit(
      {
        userId: user.id,
        userName: displayName,
        role: user.role,
        action: "Submitted signed-in crew application",
        entity: "CrewApplication",
        entityId: application.id,
        operation: "crew.submitSignedInApplication",
        before: {},
        after: application,
      },
      tx,
    );
    await notifyAdmins(
      {
        ...notificationInAppEvent("crew_application_pending", undefined, {
          en: `${displayName} applied to join the crew.`,
          zh: `${displayName} 申请加入巡查队。`,
        }),
        title: "New crew application awaiting management review",
        body: `${displayName} applied to join the crew.`,
        link: managementReviewSourceLink("CrewApplication", application.id),
      },
      undefined,
      tx,
    );
    return {
      ok: true as const,
      status: "PENDING" as const,
      applicationId: application.id,
      alreadyPending: false,
    };
  });
}

/** Live Crew application status for an authenticated user without mailbox verification. */
export async function getSignedInCrewStatus(client: DomainDb, userId: string) {
  return inTransaction(client, async (tx) => {
    await assertEnabled(tx);
    const resolved = await resolveSignedInSignupAccount(tx, userId);
    if (!resolved) return null;
    if (!resolved.ready) {
      return {
        ready: false as const,
        needsOnboarding: true as const,
      };
    }
    const { user, verifiedEmails } = resolved;
    const access = portalAccess(user);
    const application = await tx.crewApplication.findFirst({
      where: {
        OR: verifiedEmails.map((address) => ({
          email: { equals: address, mode: "insensitive" as const },
        })),
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        status: true,
        createdAt: true,
        decidedAt: true,
      },
    });
    let invitationState:
      | "AVAILABLE"
      | "USED"
      | "EXPIRED"
      | "UNAVAILABLE"
      | null = null;
    if (application?.status === "ACCEPTED") {
      const now = new Date();
      const active = await tx.registrationCode.findFirst({
        where: {
          crewApplicationId: application.id,
          kind: "CREW",
          usedAt: null,
          expiresAt: { gt: now },
          attempts: { lt: MAX_CODE_ATTEMPTS },
        },
        orderBy: { createdAt: "desc" },
        select: { id: true, usedAt: true, expiresAt: true, attempts: true },
      });
      const candidate =
        active ??
        (await tx.registrationCode.findFirst({
          where: { crewApplicationId: application.id, kind: "CREW" },
          orderBy: { createdAt: "desc" },
          select: { id: true, usedAt: true, expiresAt: true, attempts: true },
        }));
      if (!candidate) invitationState = "UNAVAILABLE";
      else if (candidate.usedAt) invitationState = "USED";
      else if (candidate.expiresAt <= now) invitationState = "EXPIRED";
      else if (candidate.attempts >= MAX_CODE_ATTEMPTS)
        invitationState = "UNAVAILABLE";
      else invitationState = "AVAILABLE";
    }
    const owned = await ownedStudentIds(tx, user.id);
    const prefills = await resolveSignedInAccountPrefills(
      tx,
      user,
      verifiedEmails,
      owned,
    );
    return {
      ready: true as const,
      needsOnboarding: false as const,
      ...signedInAccountIdentityFields(user),
      role: user.role,
      crewStatus: user.crewStatus,
      departed: access.departed,
      canParticipate: access.canParticipate,
      gradeLevel:
        user.academicProfile?.status === "REPORTED" &&
        user.academicProfile.gradeLevel != null
          ? String(user.academicProfile.gradeLevel)
          : null,
      preferredContact: prefills.preferredContact,
      application: application
        ? {
            id: application.id,
            status: application.status,
            createdAt: application.createdAt,
            decidedAt: application.decidedAt,
            invitationState,
          }
        : null,
    };
  });
}

/**
 * Issue a pre-verified Crew invitation receipt for an accepted application belonging to
 * the signed-in verified account, bypassing email entry and 4-digit mailbox challenges.
 */
export async function claimSignedInCrewInvitation(
  client: DomainDb,
  userId: string,
) {
  return inTransaction(client, async (tx) => {
    await lockUsernameNamespace(tx);
    await assertEnabled(tx);
    await lockAccountProfile(tx, userId);

    const resolved = await resolveSignedInSignupAccount(tx, userId);
    if (!resolved) throw new TRPCError({ code: "FORBIDDEN" });
    if (!resolved.ready) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "EMAIL_VERIFICATION_REQUIRED",
      });
    }
    const { user, verifiedEmails } = resolved;
    await requireSchoolParticipation(tx, user.id);
    if (user.crewStatus === "INACTIVE") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Ask Head to review suspended participation.",
      });
    }

    const application = await tx.crewApplication.findFirst({
      where: {
        OR: verifiedEmails.map((address) => ({
          email: { equals: address, mode: "insensitive" as const },
        })),
        status: "ACCEPTED",
      },
      orderBy: { createdAt: "desc" },
    });
    if (!application) throw invalid();

    const now = new Date();
    const candidate = await tx.registrationCode.findFirst({
      where: {
        crewApplicationId: application.id,
        kind: "CREW",
        usedAt: null,
        expiresAt: { gt: now },
        attempts: { lt: MAX_CODE_ATTEMPTS },
      },
      orderBy: { createdAt: "desc" },
    });
    if (!candidate) throw invalid();

    await tx.$queryRaw`SELECT id FROM "RegistrationCode" WHERE id = ${candidate.id} FOR UPDATE`;
    const grant = await tx.registrationCode.findUnique({
      where: { id: candidate.id },
    });
    if (
      !grant ||
      grant.usedAt ||
      grant.expiresAt <= now ||
      grant.attempts >= MAX_CODE_ATTEMPTS ||
      grant.crewApplicationId !== application.id ||
      grant.kind !== "CREW" ||
      (grant.email && !verifiedEmails.includes(normalizedEmail(grant.email)))
    ) {
      throw invalid();
    }

    const invitationEmail = grant.email
      ? normalizedEmail(grant.email)
      : user.email.trim().toLowerCase();
    const challengeHash = hashCode(
      freshEmailCode([
        grant.emailCodeHash,
        grant.code ? hashCode(grant.code) : null,
      ]),
    );
    const verifiedAt = new Date();
    await tx.registrationCode.update({
      where: { id: grant.id },
      data: {
        pendingEmail: invitationEmail,
        emailCodeHash: challengeHash,
        emailCodeExpiresAt: new Date(
          Math.min(+grant.expiresAt, +verifiedAt + CREW_CODE_TTL_MINUTES * 60_000),
        ),
        emailVerifiedAt: verifiedAt,
        emailCodeAttempts: 0,
      },
    });
    return deliverAccountInvitation(tx, {
      display: true,
      kind: "CREW",
      email: invitationEmail,
      sourceKey: `crew-signed-in:${application.id}:${grant.id}:${challengeHash}`,
      source: { type: "staff", id: grant.id, challenge: challengeHash },
    });
  });
}
