import {
  lockAccountProfile,
  updateAccountProfile,
} from "~/server/account-profile";
import NextAuth, { CredentialsSignin } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { cache } from "react";
import { z } from "zod";

import { env } from "~/env";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import { lockEntity } from "~/server/transactions";
import { db } from "~/server/db";
import { logWarn } from "~/server/observability/logger";
import { getFeatures } from "~/server/program/features";
import { peekRateLimit, rateLimit } from "~/server/rate-limit";
import { authConfig, isSessionAbsoluteExpired } from "./config";
import {
  SIGNIN_IDENTIFIER_MAX_LENGTH,
  SIGNIN_MAX_PER_IP,
  SIGNIN_WINDOW_MS,
  clientIpFromRequest,
  verifySigninPassword,
} from "./credentials";
import {
  extractPendingTwoFactorFromHeader,
  parsePendingTwoFactorCookie,
} from "./pending-two-factor";
import { ensureUserUsername, lockUsernameNamespace } from "./username";
import { ensureNameFallbackForRole } from "~/server/program/name-fields";
import {
  getRequestUser,
  recordVerifiedRequestUser,
} from "./request-user";

function bootstrapAdminEmails(): string[] {
  return (env.AUTH_BOOTSTRAP_ADMIN_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

type TokenAccessBoundarySource = {
  suspendedAt: Date | null;
  schoolDeparture?: {
    reason: string | null;
    observerRevoked: boolean;
  } | null;
  crewStatus: string | null;
  canTranslate: boolean;
  tuteeMember: boolean;
  mustChangePassword: boolean;
  emailVerifiedAt: Date | null;
};

function applyTokenAccessBoundary(
  token: {
    suspended?: boolean;
    departed?: boolean;
    observerRevoked?: boolean;
    crewStatus?: string | null;
    canTranslate?: boolean;
    tuteeMember?: boolean;
    mustChangePassword?: boolean;
    emailVerified?: boolean;
  },
  dbUser: TokenAccessBoundarySource,
): void {
  token.suspended = Boolean(dbUser.suspendedAt);
  token.departed = Boolean(dbUser.schoolDeparture?.reason);
  token.observerRevoked = Boolean(dbUser.schoolDeparture?.observerRevoked);
  token.crewStatus = dbUser.crewStatus ?? null;
  token.canTranslate = Boolean(dbUser.canTranslate);
  token.tuteeMember = Boolean(dbUser.tuteeMember);
  token.mustChangePassword = Boolean(dbUser.mustChangePassword);
  token.emailVerified = Boolean(dbUser.emailVerifiedAt);
}

const credentialsSchema = z.object({
  // Username or email — resolved against User.email or the linked Tutor.username.
  identifier: z.string().min(1).max(SIGNIN_IDENTIFIER_MAX_LENGTH),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});

const loginCodeSchema = z.object({
  intent: z.literal("login_2fa"),
  code: z.string().min(1).max(30),
});

/**
 * Thrown by `authorize` when credential attempts exceed the rate limit. The `code` is surfaced
 * to the sign-in server action (src/app/signin/actions.ts) so it can show a distinct
 * "too many attempts" message instead of the generic invalid-credentials one.
 */
class RateLimitedSignin extends CredentialsSignin {
  code = "rate_limited";
}

/** Direct password-only attempts against a 2FA account must not create a session. */
class TwoFactorRequiredSignin extends CredentialsSignin {
  code = "two_factor_required";
}

/**
 * Full (Node-runtime) Auth.js instance: the shared base plus the Credentials provider
 * (email + password) and the DB-backed `jwt` callback that resolves the user's role +
 * tutorId on sign-in.
 */
const {
  auth: uncachedAuth,
  handlers,
  signIn,
  signOut,
} = NextAuth({
  ...authConfig,
  providers: [
    Credentials({
      credentials: {
        identifier: { label: "Username or email", type: "text" },
        password: { label: "Password", type: "password" },
        intent: { label: "Intent", type: "text" },
        code: { label: "Verification code", type: "text" },
        invitationId: { label: "Invitation", type: "text" },
        proof: { label: "Recipient proof", type: "text" },
      },
      /**
       * Verify identifier (username OR email) + password against the database. Returns the
       * user on success or `null` on any failure (Auth.js surfaces a generic CredentialsSignin
       * error — we never reveal whether the identifier or the password was wrong).
       */
      async authorize(raw, request) {
        if (raw.intent === "account_invitation") {
          const invitation = z
            .object({
              invitationId: z
                .string()
                .regex(/^[a-z0-9]+$/i)
                .max(128),
              proof: z.string().regex(/^[a-f0-9]{64}$/),
            })
            .safeParse(raw);
          if (!invitation.success) return null;
          const ip = clientIpFromRequest(request);
          // Check per-IP, peek existing per-ID bucket, and charge global BEFORE DB verification
          // so unverified/random invitationIds never allocate namespace entries or lock out victims.
          const ipOk = rateLimit(`signin-invitation:ip:${ip}`, {
            max: 300,
            windowMs: SIGNIN_WINDOW_MS,
          }).ok;
          const idKey = `signin-invitation:id:${invitation.data.invitationId}`;
          const idOpts = { max: 10, windowMs: SIGNIN_WINDOW_MS };
          const idPeekOk = ipOk ? peekRateLimit(idKey, idOpts).ok : false;
          const globalOk = idPeekOk
            ? rateLimit("signin-invitation:global", {
                max: 600,
                windowMs: SIGNIN_WINDOW_MS,
              }).ok
            : false;
          if (!globalOk) throw new RateLimitedSignin();
          // consumeInvitationLogin enforces createdCredentialsAt !== null so established
          // password-bearing accounts must authenticate via /signin (+ 2FA).
          const { consumeInvitationLogin } = await import(
            "./account-invitations"
          );
          const user = await consumeInvitationLogin(
            invitation.data.invitationId,
            invitation.data.proof,
          );
          if (user && !rateLimit(idKey, idOpts).ok) {
            throw new RateLimitedSignin();
          }
          return user;
        }
        const loginCode = loginCodeSchema.safeParse(raw);
        if (loginCode.success) {
          // Bind 2FA completion exclusively to the server-signed HttpOnly pending challenge cookie.
          const pending = parsePendingTwoFactorCookie(
            extractPendingTwoFactorFromHeader(request?.headers.get("cookie")),
          );
          if (!pending) return null;

          const ip = clientIpFromRequest(request);
          const withinLimit =
            rateLimit(`signin-2fa:ip:${ip}`, {
              max: SIGNIN_MAX_PER_IP,
              windowMs: SIGNIN_WINDOW_MS,
            }).ok &&
            rateLimit(`signin-2fa:user:${pending.userId}`, {
              max: 20,
              windowMs: SIGNIN_WINDOW_MS,
            }).ok;
          if (!withinLimit) throw new RateLimitedSignin();

          const user = await db.user.findUnique({
            where: { id: pending.userId },
            select: {
              id: true,
              name: true,
              email: true,
              twoFactorEnabled: true,
              suspendedAt: true,
              sessionVersion: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
            },
          });
          // Suspended users still prove both factors before entering the appeal-only area.
          if (
            !user?.twoFactorEnabled ||
            user.mergedIntoId ||
            user.recoveryVoidedAt ||
            user.sessionVersion !== pending.sessionVersion
          )
            return null;
          const features = await getFeatures(db);
          if (!features.EMAIL_2FA) return null;
          const { verifyLoginCode } = await import("./two-factor");
          const ok = await verifyLoginCode(
            user.id,
            loginCode.data.code,
            pending.codeRowId,
          );
          return ok
            ? {
                id: user.id,
                name: user.name,
                email: user.email,
                sessionVersion: pending.sessionVersion,
              }
            : null;
        }

        const parsed = credentialsSchema.safeParse(raw);
        if (!parsed.success) return null;

        const verified = await verifySigninPassword(
          parsed.data.identifier,
          parsed.data.password,
          clientIpFromRequest(request),
        );
        // Verifies the password and applies brute-force guards before any session can be issued.
        if (!verified.ok) {
          if (verified.reason === "rate_limited") throw new RateLimitedSignin();
          return null;
        }
        // A password-only credentials POST cannot bypass a user's enabled second factor.
        if (verified.user.twoFactorEnabled) {
          const features = await getFeatures(db);
          if (features.EMAIL_2FA) {
            throw new TwoFactorRequiredSignin();
          }
        }

        return {
          id: verified.user.id,
          name: verified.user.name,
          email: verified.user.email,
          sessionVersion: verified.user.sessionVersion,
        };
      },
    }),
  ],
  callbacks: {
    ...authConfig.callbacks,
    /**
     * On sign-in (`user` present) we resolve role + tutorId from the database, link the
     * domain Tutor record by matching email, apply the bootstrap-admin grant, and cache the
     * values on the token. Subsequent requests reload permissions from the database.
     */
    async jwt({ token, user }) {
      if (user?.id) {
        // The provider captured this generation with credential evidence. Refreshing it from
        // the DB here would incorrectly turn an old password checked before a reset into a login.
        if (!Number.isSafeInteger(user.sessionVersion)) return null;
        const userId = user.id;

        // Bootstrap role: ONLY the first address in AUTH_BOOTSTRAP_ADMIN_EMAILS may
        // automatically elevate to HEAD, and strictly when zero live HEAD accounts exist.
        // Secondary addresses are never auto-elevated; once a live HEAD exists, operators
        // should clear AUTH_BOOTSTRAP_ADMIN_EMAILS and manage roles in the app.
        const emails = bootstrapAdminEmails();

        // Fast path: verify credential generation under a per-user row lock (FOR SHARE) with
        // no global advisory locks and no writes. Only enter the serialized mutation path when
        // a legacy tutor email link, bootstrap elevation, or username reconciliation is needed.
        const initial = await db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
          const current = await tx.user.findUnique({
            where: { id: userId },
            select: {
              id: true,
              name: true,
              email: true,
              username: true,
              role: true,
              emailVerifiedAt: true,
              mustChangePassword: true,
              tuteeMember: true,
              crewStatus: true,
              canTranslate: true,
              suspendedAt: true,
              schoolDeparture: {
                select: { reason: true, observerRevoked: true },
              },
              tutorId: true,
              tutorAccessRevoked: true,
              sessionVersion: true,
              historyAccessRevision: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
              tutor: { select: { id: true, username: true } },
            },
          });
          if (
            !current ||
            current.mergedIntoId ||
            current.recoveryVoidedAt ||
            current.sessionVersion !== user.sessionVersion
          )
            return null;
          return current;
        });
        if (!initial) return null;

        const initialEmail =
          (initial.email ?? user.email ?? token.email ?? null)?.toLowerCase() ??
          null;
        const initialIsDesignatedHead = initialEmail
          ? emails[0] === initialEmail
          : false;
        const initialIsSecondaryBootstrap = initialEmail
          ? emails.slice(1).includes(initialEmail)
          : false;
        const isSuspended = Boolean(initial.suspendedAt);
        if (!isSuspended && initialIsSecondaryBootstrap) {
          logWarn("auth", "bootstrap_secondary_email_ignored", {
            configuredCount: emails.length,
          });
        } else if (!isSuspended && emails.length > 0 && initial.role === "HEAD") {
          logWarn("auth", "bootstrap_configured_with_live_head", {
            configuredCount: emails.length,
          });
        }

        const needsTutorLinkCheck =
          !isSuspended &&
          initial.role === "TUTOR" &&
          !initial.tutorId &&
          !initial.tutorAccessRevoked &&
          Boolean(initialEmail) &&
          Boolean(initial.emailVerifiedAt);
        const needsBootstrapCheck =
          !isSuspended &&
          initialIsDesignatedHead &&
          Boolean(initial.emailVerifiedAt) &&
          initial.role !== "HEAD";
        const usernameManagedAtSignIn =
          !isSuspended &&
          (Boolean(initial.tutor) ||
            (initial.role !== "VIEWER" && initial.role !== "STUDENT"));
        const needsUsernameSync =
          usernameManagedAtSignIn &&
          (!initial.username ||
            (Boolean(initial.tutor) &&
              initial.tutor?.username !== initial.username));

        let dbUser: {
          id: string;
          name: string | null;
          email: string;
          role: typeof initial.role;
          tutorId: string | null;
          tutorAccessRevoked: boolean;
          sessionVersion: number;
          historyAccessRevision: number;
          mergedIntoId: string | null;
        } & TokenAccessBoundarySource = initial;
        let shouldEnsureUsername = needsUsernameSync;

        if (needsTutorLinkCheck || needsBootstrapCheck) {
          // Load legacy tutor-link module BEFORE opening the locked mutation
          // transaction so cold module compilation never runs while holding DB locks.
          const resolveTutorLink = needsTutorLinkCheck
            ? (await import("./tutor-link")).resolveTutorLink
            : undefined;
          // Separate transaction after releasing FOR SHARE so canonical lock order holds:
          // username-namespace -> program:leadership -> account-profile -> User FOR UPDATE.
          const mutated = await db.$transaction(async (tx) => {
            await lockUsernameNamespace(tx);
            if (needsBootstrapCheck) await lockEntity(tx, "program:leadership");
            await lockAccountProfile(tx, userId);
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
            const credentialState = await tx.user.findUnique({
              where: { id: userId },
              select: {
                id: true,
                name: true,
                email: true,
                role: true,
                emailVerifiedAt: true,
                mustChangePassword: true,
                tuteeMember: true,
                crewStatus: true,
                canTranslate: true,
                suspendedAt: true,
                schoolDeparture: {
                  select: { reason: true, observerRevoked: true },
                },
                tutorId: true,
                tutorAccessRevoked: true,
                sessionVersion: true,
                historyAccessRevision: true,
                mergedIntoId: true,
                recoveryVoidedAt: true,
              },
            });
            if (
              !credentialState ||
              credentialState.mergedIntoId ||
              credentialState.recoveryVoidedAt ||
              credentialState.sessionVersion !== user.sessionVersion
            )
              return null;
            if (credentialState.suspendedAt) {
              return { user: credentialState, mutated: false };
            }
            const lockedEmail = credentialState.email?.toLowerCase() ?? null;
            const isDesignatedHead = lockedEmail
              ? emails[0] === lockedEmail
              : false;
            // Resolve the optional legacy link under the same account locks as
            // issuance so a reviewed transfer cannot leave an obsolete email claim.
            const tutorId =
              needsTutorLinkCheck &&
              resolveTutorLink &&
              lockedEmail &&
              credentialState.emailVerifiedAt
                ? await resolveTutorLink(tx, userId, lockedEmail)
                : credentialState.tutorId;
            const hasNewTutorLink = Boolean(
              tutorId && tutorId !== credentialState.tutorId,
            );
            let roleBump: "HEAD" | undefined;
            if (
              needsBootstrapCheck &&
              isDesignatedHead &&
              credentialState.emailVerifiedAt &&
              credentialState.role !== "HEAD"
            ) {
              const liveHeadCount = await tx.user.count({
                where: {
                  role: "HEAD",
                  mergedIntoId: null,
                  recoveryVoidedAt: null,
                },
              });
              if (liveHeadCount === 0) {
                roleBump = "HEAD";
                if (emails.length > 1) {
                  logWarn("auth", "bootstrap_secondary_emails_ignored", {
                    configuredCount: emails.length,
                  });
                }
              } else {
                logWarn("auth", "bootstrap_skipped_live_head_exists", {
                  liveHeadCount,
                  configuredCount: emails.length,
                });
              }
            }

            if (!hasNewTutorLink && !roleBump) {
              return { user: credentialState, mutated: false };
            }

            // Persist the linkage/role bump so the admin UI can manage them later.
            if (roleBump) await ensureNameFallbackForRole(tx, userId, roleBump);
            const updated = await tx.user.update({
              where: { id: userId },
              data: {
                ...(hasNewTutorLink && tutorId ? { tutorId } : {}),
                ...(roleBump
                  ? { role: roleBump, profileVersion: { increment: 1 } }
                  : {}),
              },
              select: {
                id: true,
                name: true,
                email: true,
                role: true,
                emailVerifiedAt: true,
                mustChangePassword: true,
                tuteeMember: true,
                crewStatus: true,
                canTranslate: true,
                suspendedAt: true,
                schoolDeparture: {
                  select: { reason: true, observerRevoked: true },
                },
                tutorId: true,
                tutorAccessRevoked: true,
                sessionVersion: true,
                historyAccessRevision: true,
                mergedIntoId: true,
              },
            });
            if (hasNewTutorLink) await updateAccountProfile(tx, userId);
            if (roleBump) {
              await tx.auditLog.create({
                data: {
                  userId: updated.id,
                  userName: updated.name ?? null,
                  operation: "auth.bootstrapHead",
                  action: "Elevated designated bootstrap account to HEAD",
                  entity: "User",
                  entityId: updated.id,
                  details: {
                    previousRole: credentialState.role,
                    nextRole: roleBump,
                  },
                },
              });
              const { reconcileManagementReviewNotifications } = await import(
                "~/server/notifications/management-reconcile"
              );
              await reconcileManagementReviewNotifications(tx);
            }
            return { user: updated, mutated: true };
          });
          if (!mutated) return null;
          dbUser = mutated.user;
          if (mutated.mutated) shouldEnsureUsername = true;
        }

        // Uphold the "every account has a username" invariant — assign or reconcile only when
        // missing, diverged from the linked tutor mirror, or newly linked/promoted above.
        if (shouldEnsureUsername) {
          await ensureUserUsername(dbUser.id);
        }

        token.sub = dbUser.id;
        token.authTime = Date.now();
        token.sessionVersion = user.sessionVersion;
        token.historyAccessRevision = dbUser.historyAccessRevision;
        token.role = dbUser.role;
        token.name = dbUser.name;
        if (dbUser.email !== undefined) token.email = dbUser.email;
        token.tutorId =
          dbUser.role === "VIEWER" || dbUser.tutorAccessRevoked
            ? null
            : dbUser.tutorId;
        applyTokenAccessBoundary(token, dbUser);
      } else if (token.sub) {
        // Token reuse (no fresh sign-in): keep the linked `tutorId` in sync with the DB so a
        // can-tutor toggle — which links/creates the Tutor (or archives it) on `/admin/users` —
        // takes effect on the next request without forcing a re-login; roles and primary email
        // refresh here too. Reuses the request-scoped `getRequestUser` cache so layouts and page
        // guards in the same SSR render avoid 2–4 redundant sequential `User` lookups.
        const dbUser = await getRequestUser(token.sub);
        // A deleted account must lose its session instead of bouncing between /student and /signin.
        if (
          !dbUser ||
          dbUser.mergedIntoId ||
          dbUser.recoveryVoidedAt ||
          !Number.isSafeInteger(token.sessionVersion) ||
          dbUser.sessionVersion !== token.sessionVersion
        )
          return null;
        const expectedHistoryRevision = token.historyAccessRevision ?? 0;
        const dbHistoryRevision = dbUser.historyAccessRevision ?? 0;
        if (
          !Number.isSafeInteger(expectedHistoryRevision) ||
          expectedHistoryRevision < 0 ||
          dbHistoryRevision !== expectedHistoryRevision
        )
          return null;
        if (isSessionAbsoluteExpired(token.authTime, dbUser.role)) return null;
        recordVerifiedRequestUser(dbUser);
        token.tutorId =
          dbUser.role === "VIEWER" || dbUser.tutorAccessRevoked
            ? null
            : dbUser.tutorId;
        token.role = dbUser.role;
        token.historyAccessRevision = dbHistoryRevision;
        token.name = dbUser.name;
        if (dbUser.email !== undefined) token.email = dbUser.email;
        applyTokenAccessBoundary(token, dbUser);
      }
      return token;
    },
  },
});

const auth = cache(uncachedAuth);

export { auth, handlers, signIn, signOut };
