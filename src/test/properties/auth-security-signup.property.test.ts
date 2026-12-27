import { afterEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { TRPCError } from "@trpc/server";
import { encode } from "next-auth/jwt";
import { type Session } from "next-auth";
import { NextRequest } from "next/server";
import { Client, types } from "pg";

import {
  boundedDateArb,
  hexStringArb,
  isoDateKeyArb,
  permuteWithKeys,
  PROP_RUNS,
  prototypeKeyArb,
  reverseObjectKeys,
  safeIdArb,
  schoolYearArb,
} from "./helpers";

import { returnDestination } from "~/lib/return-destination";
import { sanitizeAuthRedirectUrl } from "~/server/auth/config";
import { canonicalOfferedGrades } from "~/server/program/profile-policy";
import { emailOrigin, notificationDestination } from "~/server/email/urls";
import { shortSignupHref } from "~/lib/public-signup-links";
import {
  requestBoardTarget,
  requestStaffDestination,
} from "~/lib/request-notification-destination";
import { notificationEvents } from "~/lib/notification-events";

import {
  isEmailCodeFormat,
  normalizeEmailCode,
  normalizeRegCode,
  normalizeRegCodeDraft,
} from "~/lib/registration-code";
import { isManagementCode, REGISTRATION_KINDS } from "~/lib/registration-kind";
import {
  EMAIL_CODE_LENGTH,
  generateEmailVerificationCode,
  generateRegistrationCode,
  REG_CODE_ALPHABET,
  REG_CODE_LENGTH,
} from "~/server/auth/code";
import {
  hashCode,
  registrationCompletionProof,
} from "~/server/auth/registration";
import {
  extractPendingTwoFactorFromHeader,
  parsePendingTwoFactorCookie,
  PENDING_2FA_COOKIE,
  PENDING_2FA_MAX_LIFETIME_MS,
  PENDING_2FA_MAX_RESENDS,
  serializePendingTwoFactorCookie,
  type PendingTwoFactorPayload,
} from "~/server/auth/pending-two-factor";
import {
  createUnsubscribeToken,
  UNSUBSCRIBE_TTL_SECONDS,
  verifyUnsubscribeToken,
} from "~/server/email/unsubscribe-token";
import {
  REQUEST_APPEAL_TTL_MS,
  requestAppealToken,
  verifyRequestAppealToken,
} from "~/server/email/request-appeal-token";

import {
  NEW_PASSWORD_MIN_LENGTH,
  newPasswordLengthError,
  PASSWORD_MAX_LENGTH,
} from "~/lib/password-contract";
import { hashesEqual } from "~/server/auth/timing-safe";
import { hashPassword, verifyPassword } from "~/server/auth/password";
import {
  PASSWORD_CONFIRMATION_MAX_ATTEMPTS,
  verifyPasswordConfirmation,
  verifyPasswordConfirmationAsync,
} from "~/server/auth/password-confirmation";
import { evaluateScheduleEventsAccess } from "~/server/auth/session-version";

import {
  accountUsernameSchema,
  defaultUsername,
  USERNAME_MAX_LENGTH,
  usernameCandidates,
  usernameSlug,
} from "~/lib/username";
import { splitDisplayName } from "~/server/auth/username-core";
import {
  ALL_GRADES,
  isLatinPrimaryName,
  profilePolicySchema,
} from "~/lib/profile-policy";
import {
  fullPersonName,
  personNameEdit,
  preservesLegacyName,
  unsplitLegacyName,
  type PersonNameDraft,
} from "~/lib/person-name";
import {
  hasDisplayableName,
  NAME_ACCOUNT_TYPES,
  NAME_FIELD_KEYS,
  nameFieldPolicies,
  normalizeNewNames,
  type NameFieldStates,
} from "~/lib/name-field-policy";
import {
  academicInput,
  academicSummary,
  needsAcademicConfirmationForParticipation,
  normalizeGrade,
  type AcademicRecord,
} from "~/lib/academics";
import { graduationYear } from "~/lib/period";

import {
  earliestFutureRecruitmentOpening,
  effectiveNextRecruitmentOpening,
} from "~/lib/next-recruitment";
import { isSignupWindowOpen, signupCountdown } from "~/lib/signup-window";
import {
  publicSignupView,
  resolvePublicTransitionSchedule,
  type PublicRefreshScheduleState,
  type PublicSignupTransition,
} from "~/lib/public-signup-transition";
import { recruitmentStatus, type RecruitmentWindow } from "~/lib/recruitment";
import {
  changeTutorSubjectRow,
  fieldStateSchema,
  hasEnoughDistinctSubjects,
  normalizeTuteeFields,
  normalizeTutorSubject,
  reconcileSelectedIds,
  requiredSignupSubjectCount,
  SIGNUP_FIELDS,
  signupSettings,
  type FieldSettings,
  type FieldState,
  type TuteeFields,
  type TutorSubjectFields,
} from "~/lib/signup-fields";
import {
  demandedTuteeSubjectCount,
  hasEnoughTuteeAvailabilitySlots,
  minimumTuteeAvailabilitySlots,
  surveyInput,
} from "~/lib/student-signup";
import {
  isLiveUnconfirmedSurvey,
  isOverdueUnconfirmedSurvey,
  liveUnconfirmedSurveyDueAt,
  liveUnconfirmedSurveyWhere,
} from "~/server/live-unconfirmed-survey";
import {
  currentStudentSignupPayload,
  effectiveStudentSignupEditedAt,
  nextStudentSignupEditedAt,
  STUDENT_SIGNUP_INTENT_TTL_MS,
  studentSignupAnswersEqual,
  studentSignupIntentDigest,
  studentSignupIntentExpiresAt,
} from "~/server/student-signup-answers";
import { resolveSurveyAcademicIntake } from "~/server/student-survey";
import {
  bySignupPriority,
  isCurrentManualSignup,
  signupRequestGroup,
} from "~/lib/signup-request-groups";
import {
  SUBJECT_DROP_COOLDOWN_MS,
  activeDroppedSubjectIds,
  canReopenSubjectDrop,
  canRequestSubjectDrop,
  computeSubjectDropReopenEligibleAt,
  cooldownLockedDroppedSubjectIds,
  isActiveSubjectDrop,
  isSubjectDropLockedByCooldown,
  remainingActiveSubjectCount,
  requiresQuarterWithdrawal,
} from "~/lib/subject-drop";
import { requestEmailStatus } from "~/lib/request-email-status";
import {
  matchesRequestQueueFilter,
  type RequestQueueFilterValue,
} from "~/app/(admin)/admin/requests/request-queue-filter";

import { portalAccess } from "~/lib/portal-access";
import { MESSAGE_ROLES } from "~/lib/messaging";
import {
  availableMessageRecipientWhere,
  canSendDirectMessage,
  canUseActiveTuteeMessaging,
} from "~/server/messaging-permissions";
import {
  accountMembership,
  membershipSchema,
} from "~/lib/account-membership";
import { hasReadyCredentials } from "~/lib/account-readiness";
import {
  computeMissingProfileFields,
  isProfileCompletionDraftReady,
  isProfileCompletionFieldReady,
  type ProfileCompletionDraft,
  type ProfileCompletionEvaluationInput,
} from "~/lib/profile-completion";
import {
  captchaAction,
  captchaGrantInput,
  captchaScene,
  type CaptchaPublicConfig,
} from "~/lib/captcha";

import {
  canonicalizeClientIp,
  trustedClientIp,
} from "~/server/auth/client-ip";
import {
  clearRateLimitKey,
  peekRateLimit,
  rateLimit,
  rateLimitEntryCountForTest,
  resetRateLimitsForTest,
  resolveRateLimitNamespace,
} from "~/server/rate-limit";
import { readStudentSignupRestriction } from "~/server/student-intake-restriction";
import {
  resolveSignedInAccountPrefills,
  type SignedInSignupUser,
} from "~/server/auth/signed-in-signup";
import { readBoundedRequestBody } from "~/server/bounded-request-body";
import { isHealthProbeRequest } from "~/server/health-probe";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
  trackInFlightRequest,
  waitForInFlightRequests,
  withInFlightRequest,
} from "~/server/shutdown";
import {
  resetSignupBurstsForTest,
  signupBurst,
  SignupRetry,
  type SignupLane,
} from "~/server/signup-admission";
import {
  DEFAULT_TRPC_MAX_BODY_BYTES,
  EXTENDED_AUTH_BODY_PATHS,
  MEDIUM_TRPC_MAX_BODY_BYTES,
  RECORD_TRANSFER_BODY_PATHS,
  RECORD_TRANSFER_MAX_BODY_BYTES,
  hasVerifiedSessionCookie,
  ingressMaxBodyBytes,
  signupIngress,
  signupLane,
} from "~/server/signup-ingress";
import { TRPC_BATCH_OPTIONS } from "~/lib/trpc-batch";
import { authConfig } from "~/server/auth/config";
import {
  recoverInvalidSession,
  withoutSessionRefreshCookies,
} from "~/server/auth/session-recovery";
import { isSessionCurrent } from "~/server/auth/session-version";
import {
  assertIsolatedTestDatabase,
  TEST_DATABASE_GUARD_ERROR,
} from "~/server/database-test-safety";
import {
  configureUtcPgTimestamps,
  utcDatabaseUrl,
} from "~/server/database-url";
import {
  CSP_NONCE_HEADER,
  attachProxyRequestHeaderOverrides,
  buildEnforcedCsp,
  generateCspNonce,
} from "~/server/security-headers";
import { NextResponse } from "next/server";

// ---------------------------------------------------------------------------
// Shared local helpers & arbitraries (fast-check v4 APIs only)
// ---------------------------------------------------------------------------

const envRecord: Record<string, string | undefined> = process.env;

function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T,
): T {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, envRecord[key]);
    if (value === undefined) {
      Reflect.deleteProperty(envRecord, key);
    } else {
      envRecord[key] = value;
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, prev] of saved) {
      if (prev === undefined) {
        Reflect.deleteProperty(envRecord, key);
      } else {
        envRecord[key] = prev;
      }
    }
  }
}

function streamRequest(
  stream: ReadableStream<Uint8Array>,
  headers: HeadersInit = {},
  url = "https://school.example.test/api/test",
): Request {
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  };
  return new Request(url, init);
}

const fieldStateArb: fc.Arbitrary<FieldState> = fc.constantFrom(
  "hidden",
  "optional",
  "required",
);

const nameFieldStatesArb: fc.Arbitrary<NameFieldStates> = fc.record({
  firstName: fieldStateArb,
  lastName: fieldStateArb,
  preferredName: fieldStateArb,
  alternativeNames: fieldStateArb,
});

const safeSegmentArb = fc.string({
  unit: fc.constantFrom(
    ..."abcdefghijklmnopqrstuvwxyz0123456789-_".split(""),
  ),
  minLength: 1,
  maxLength: 12,
});

const hostLabelArb = fc.string({
  unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
  minLength: 1,
  maxLength: 12,
});

const publicHostArb = fc
  .tuple(
    hostLabelArb.filter((s) => s !== "127" && !s.startsWith("localhost")),
    fc.constantFrom("example.com", "school.org", "app.edu"),
  )
  .map(([sub, tld]) => `${sub}.${tld}`);

const ipv4Arb: fc.Arbitrary<string> = fc
  .tuple(
    fc.integer({ min: 1, max: 254 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 1, max: 254 }),
  )
  .map((octets) => octets.join("."));

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Flip the trailing unused bits of a canonical 43-char base64url SHA-256 digest
 * so Buffer.from(..., "base64url") decodes to the exact same 32 bytes while the
 * text representation is non-canonical. */
function makeNonCanonicalBase64Url43(canonical: string, delta: 1 | 2 | 3): string {
  const lastChar = canonical.at(-1);
  if (!lastChar) return canonical;
  const idx = BASE64URL_ALPHABET.indexOf(lastChar);
  const altChar = BASE64URL_ALPHABET[idx + delta];
  if (!altChar) return canonical;
  return `${canonical.slice(0, -1)}${altChar}`;
}

afterEach(() => {
  resetRateLimitsForTest();
  resetSignupBurstsForTest();
  resetShutdownStateForTest();
  vi.restoreAllMocks();
});

// ===========================================================================
// Cluster 1: Open-redirect prevention, email origin & safe links
// ===========================================================================

describe("Cluster 1: Open-redirect prevention, email origin & safe links (fd2986ae6, 24ef7130e, 1961110e7, 17abd7f99)", () => {
  it("returnDestination always returns a safe single-slash local destination and is idempotent", () => {
    const adversarialArb = fc.oneof(
      fc.string({ maxLength: 80 }),
      fc.constantFrom(
        "",
        "//evil.example/path",
        "///evil.example",
        "/\\evil.example",
        "https://evil.example/admin",
        "http://user:pass@app.example/dashboard",
        "javascript:alert(1)",
        "/api/trpc/health",
        "/api",
        "/login",
        "/login?callbackUrl=/admin",
        "/signin",
        "/signin?callbackUrl=/admin",
        "/signout/confirm",
        "/logout",
        "/logout/confirm",
        "/%61pi/auth/signout",
        "/%6cogin",
        "/%6cogout",
        "/%73ignin",
        "/%73ignout",
        "/messages\r\nSet-Cookie: a=1",
        "/messages\u007fevil",
        "/messages%2f..%2fevil",
        "/messages%5cevil",
        "/messages%00evil",
        "/messages%7fevil",
        "/%E0%A4%A",
        "/%ZZ",
        "/%",
        "/.//evil.example",
        "/a/..//evil.example",
      ),
      fc.constant(null),
      fc.constant(undefined),
      fc.integer(),
      fc.dictionary(fc.string({ maxLength: 6 }), fc.string({ maxLength: 6 }), {
        noNullPrototype: true,
      }),
    );

    fc.assert(
      fc.property(adversarialArb, (input) => {
        const out = returnDestination(input, "https://app.example");
        expect(out.startsWith("/")).toBe(true);
        expect(out.startsWith("//")).toBe(false);
        expect(/[\\\s\u0000-\u001f\u007f]/.test(out)).toBe(false);
        const parsed = new URL(out, "https://internal.invalid");
        const decodedPathname = decodeURIComponent(parsed.pathname);
        expect(/%(?:2f|5c)/i.test(parsed.pathname)).toBe(false);
        expect(
          /^\/(?:api|login|signin|signout|logout)(?:\/|$)/i.test(
            parsed.pathname,
          ),
        ).toBe(false);
        expect(
          /^\/(?:api|login|signin|signout|logout)(?:\/|$)/i.test(
            decodedPathname,
          ),
        ).toBe(false);
        expect(returnDestination(out, "https://app.example")).toBe(out);
        expect(returnDestination(out)).toBe(out);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Percent-encoded blocked routes, literal DEL (\u007f), and malformed % encodings
    // must all fall back to "/" (issue #1164 / #1190).
    fc.assert(
      fc.property(
        fc.constantFrom(
          "/%61pi",
          "/%61pi/auth/signout",
          "/%61%70%69/trpc",
          "/%41pi/health",
          "/%6cogin",
          "/%73ignin",
          "/%73%69%67%6e%69%6e",
          "/%73ignout",
          "/%73ignout/confirm",
          "/%6cogout",
          "/%6cogout/confirm",
        ),
        safeSegmentArb,
        fc.constantFrom("%", "%2", "%ZZ", "%E0%A4%A", "%G0"),
        (encodedBlocked, tail, badPercent) => {
          expect(returnDestination(encodedBlocked)).toBe("/");
          expect(returnDestination(encodedBlocked, "https://app.example")).toBe(
            "/",
          );
          expect(returnDestination(`${encodedBlocked}/${tail}?next=/admin`)).toBe(
            "/",
          );
          expect(returnDestination(`/${tail}\u007f/page`)).toBe("/");
          expect(
            returnDestination(`/${tail}?k=v\u007f`, "https://app.example"),
          ).toBe("/");
          expect(returnDestination(`/${badPercent}`)).toBe("/");
          expect(
            returnDestination(`/${tail}/${badPercent}`, "https://app.example"),
          ).toBe("/");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("returnDestination collapses dot-segment protocol-relative tricks to '/'", () => {
    fc.assert(
      fc.property(
        fc.array(safeSegmentArb, { minLength: 0, maxLength: 3 }),
        publicHostArb,
        safeSegmentArb,
        (prefix, host, tail) => {
          const ups = prefix.map(() => "..");
          const trick1 = `/.//${host}/${tail}`;
          const trick2 = `/${[...prefix, ...ups].join("/")}${prefix.length > 0 ? "/" : ""}/${host}/${tail}`;
          expect(returnDestination(trick1)).toBe("/");
          expect(returnDestination(trick1, "https://app.example")).toBe("/");
          expect(returnDestination(trick2)).toBe("/");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("returnDestination preserves %2F/%5C in query params while rejecting them in path segments and rejecting encoded control chars anywhere", () => {
    const safeRouteArb = fc
      .array(
        safeSegmentArb.filter(
          (seg) =>
            !["api", "login", "signin", "signout", "logout"].includes(seg),
        ),
        { minLength: 1, maxLength: 3 },
      )
      .map((segs) => `/${segs.join("/")}`);

    fc.assert(
      fc.property(
        safeRouteArb,
        safeSegmentArb,
        safeSegmentArb,
        safeSegmentArb,
        fc.constantFrom("%2F", "%2f", "%5C", "%5c"),
        fc.constantFrom("%00", "%0a", "%0D", "%1f", "%7F"),
        (route, qKey, left, right, encodedSep, encodedCtrl) => {
          const withQuerySep = `${route}?${qKey}=${left}${encodedSep}${right}`;
          expect(returnDestination(withQuerySep)).toBe(withQuerySep);
          expect(returnDestination(withQuerySep, "https://app.example")).toBe(
            withQuerySep,
          );
          expect(returnDestination(returnDestination(withQuerySep))).toBe(
            withQuerySep,
          );

          const withPathSep = `${route}${encodedSep}${right}?${qKey}=${left}`;
          expect(returnDestination(withPathSep)).toBe("/");
          expect(returnDestination(withPathSep, "https://app.example")).toBe(
            "/",
          );

          const withQueryCtrl = `${route}?${qKey}=${left}${encodedCtrl}${right}`;
          expect(returnDestination(withQueryCtrl)).toBe("/");
          expect(returnDestination(withQueryCtrl, "https://app.example")).toBe(
            "/",
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("returnDestination rejects cross-origin & credentialed URLs and preserves safe same-origin URLs", () => {
    const safeRouteArb = fc
      .array(
        safeSegmentArb.filter(
          (seg) =>
            !["api", "login", "signin", "signout", "logout"].includes(seg),
        ),
        { minLength: 1, maxLength: 3 },
      )
      .map((segs) => `/${segs.join("/")}`);

    fc.assert(
      fc.property(
        publicHostArb,
        publicHostArb,
        safeRouteArb,
        safeSegmentArb,
        safeSegmentArb,
        safeSegmentArb,
        (originHost, otherHost, route, qKey, qVal, frag) => {
          const origin = `https://${originHost}`;
          const sameOriginUrl = `${origin}${route}?${qKey}=${qVal}#${frag}`;
          expect(returnDestination(sameOriginUrl, origin)).toBe(
            `${route}?${qKey}=${qVal}#${frag}`,
          );
          expect(returnDestination(sameOriginUrl)).toBe("/");

          const credentialed = `https://user:pass@${originHost}${route}`;
          expect(returnDestination(credentialed, origin)).toBe("/");

          if (otherHost !== originHost) {
            expect(
              returnDestination(`https://${otherHost}${route}`, origin),
            ).toBe("/");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("emailOrigin enforces strict public HTTPS origins in production", () => {
    fc.assert(
      fc.property(
        publicHostArb,
        fc.option(fc.integer({ min: 8000, max: 9999 }), { nil: undefined }),
        fc.boolean(),
        (host, port, trailingSlash) => {
          const portPart = port !== undefined ? `:${port}` : "";
          const slashPart = trailingSlash ? "/" : "";
          const validHttps = `https://${host}${portPart}${slashPart}`;
          const expectedOrigin = `https://${host}${portPart}`;

          withEnv({ NODE_ENV: "production", AUTH_URL: validHttps }, () => {
            expect(emailOrigin()).toBe(expectedOrigin);
          });

          const invalidProdUrls = [
            `http://${host}${portPart}`,
            `https://user:pass@${host}`,
            `https://${host}/subpath`,
            `https://${host}?q=1`,
            `https://${host}#hash`,
            "https://localhost",
            "https://localhost:3000",
            "https://127.0.0.1",
            "https://[::1]",
            "https://0.0.0.0",
            "",
          ];
          for (const bad of invalidProdUrls) {
            withEnv({ NODE_ENV: "production", AUTH_URL: bad }, () => {
              expect(() => emailOrigin()).toThrow();
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("notificationDestination strips /admin* for non-staff roles and preserves safe destinations for staff", () => {
    const accountEvents = new Set([
      "primary_changed",
      "secondary_added",
      "secondary_removed",
      "security_changed",
      "information_changed",
    ]);
    const otherEvents = notificationEvents.filter((e) => !accountEvents.has(e));
    const nonStaffRoles = ["STUDENT", "TUTOR", "CREW", "VIEWER", "GUEST"];
    const staffRoles = ["HEAD", "ADMIN", "COORDINATOR"];

    fc.assert(
      fc.property(
        fc.constantFrom(...otherEvents),
        safeSegmentArb,
        fc.constantFrom(...nonStaffRoles),
        fc.constantFrom(...staffRoles),
        (event, subPath, nonStaff, staff) => {
          const adminPath = `/admin/${subPath}`;
          expect(
            notificationDestination("general", event, adminPath, nonStaff),
          ).toBe("/");
          expect(
            notificationDestination("general", event, "/admin", nonStaff),
          ).toBe("/");
          expect(
            notificationDestination("general", event, adminPath, staff),
          ).toBe(adminPath);
          expect(
            notificationDestination("messages", event, adminPath, staff),
          ).toBe("/messages");
          expect(
            notificationDestination(
              "general",
              "not_a_real_event",
              adminPath,
              staff,
            ),
          ).toBe("/my-account");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("shortSignupHref is idempotent, passes through non-local/protocol-relative URLs, and preserves query+fragment", () => {
    const longToShort: readonly [string, string][] = [
      ["/register-account", "/register"],
      ["/signup", "/tutee"],
      ["/tutee-signup", "/tutee"],
      ["/signup/account", "/tutee/account"],
      ["/tutee-signup/account", "/tutee/account"],
      ["/tutor-signup", "/tutor"],
      ["/viewer-signup", "/viewer"],
      ["/crew-signup", "/crew"],
    ];

    fc.assert(
      fc.property(
        fc.constantFrom(...longToShort),
        fc.option(
          fc.tuple(safeSegmentArb, safeSegmentArb).map(([k, v]) => `?${k}=${v}`),
          { nil: "" },
        ),
        fc.option(safeSegmentArb.map((f) => `#${f}`), { nil: "" }),
        publicHostArb,
        ([longPath, shortPath], query, hash, host) => {
          const full = `${longPath}${query}${hash}`;
          const mapped = shortSignupHref(full);
          expect(mapped).toBe(`${shortPath}${query}${hash}`);
          expect(shortSignupHref(mapped)).toBe(mapped);

          const external = `https://${host}${full}`;
          expect(shortSignupHref(external)).toBe(external);

          const protoRelative = `//${host}${full}`;
          expect(shortSignupHref(protoRelative)).toBe(protoRelative);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("requestStaffDestination and requestBoardTarget round-trip survey/signup IDs and reject invalid hashes", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("survey" as const, "signup" as const),
        safeIdArb(1, 64),
        (kind, id) => {
          const dest = requestStaffDestination({ kind, id });
          const hash = dest.slice(dest.indexOf("#"));
          expect(requestBoardTarget(hash)).toEqual({ kind, id });

          const appDest = requestStaffDestination({ kind: "application", id });
          const appHash = appDest.slice(appDest.indexOf("#"));
          expect(requestBoardTarget(appHash)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          safeIdArb(129, 160).map((id) => `#request-survey-${id}`),
          fc.constantFrom(
            "",
            "#request-survey-",
            "#request-application-abc",
            "request-survey-abc",
            "#request-signup-bad/id",
            "#request-signup-bad%20id",
          ),
        ),
        (badHash) => {
          expect(requestBoardTarget(badHash)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ===========================================================================
// Cluster 2: Registration codes, email codes & signed capability tokens
// ===========================================================================

describe("Cluster 2: Registration codes, email codes & signed capability tokens (abff79277 / #451, ae68f2d70, 7702b3389, 6de9e2a9d, d1c389cc0, 2994ed583)", () => {
  it("normalizeRegCode & normalizeRegCodeDraft are idempotent, stay in [0-9A-Z] without 'O', and honor digit/mixed rules", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), fc.boolean(), (raw, keep) => {
        const norm = normalizeRegCode(raw);
        expect(/^[0-9A-Z]*$/.test(norm)).toBe(true);
        expect(norm.includes("O")).toBe(false);
        expect(normalizeRegCode(norm)).toBe(norm);

        const draft = normalizeRegCodeDraft(raw, keep);
        expect(/^[0-9A-Z]*$/.test(draft)).toBe(true);
        expect(draft.includes("O")).toBe(false);
        expect(normalizeRegCodeDraft(draft, keep)).toBe(draft);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Pure-digit strings preserve every '1' and leading zeros.
    const digitsArb = fc.string({
      unit: fc.constantFrom(..."0123456789".split("")),
      minLength: 1,
      maxLength: 10,
    });
    fc.assert(
      fc.property(digitsArb, (digits) => {
        const padded = `  0${digits}1  `;
        expect(normalizeRegCode(padded)).toBe(`0${digits}1`);
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // Mixed 5-char codes map '1' -> 'I' unless preserveLegacyDigits === true.
    const letterArb = fc.constantFrom(..."ABCDEFGHJKLMNPQRSTUVWXYZ".split(""));
    const nonOAlnumArb = fc.constantFrom(
      ..."0123456789ABCDEFGHJKLMNPQRSTUVWXYZ".split(""),
    );
    fc.assert(
      fc.property(
        letterArb,
        nonOAlnumArb,
        nonOAlnumArb,
        nonOAlnumArb,
        fc.array(fc.integer({ min: 0, max: 100 }), {
          minLength: 5,
          maxLength: 5,
        }),
        (letter, a, b, c, keys) => {
          const chars = permuteWithKeys([letter, "1", a, b, c], keys);
          const raw = chars.join("");
          const normalized = normalizeRegCode(raw);
          expect(normalized.length).toBe(5);
          expect(normalized.includes("1")).toBe(false);
          expect(normalized).toBe(raw.replace(/1/g, "I"));

          const legacy = normalizeRegCodeDraft(raw, true);
          expect(legacy).toBe(raw);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("generated registration/email codes are fixed points and registrationKind classification is exact", () => {
    for (let i = 0; i < PROP_RUNS.fast; i++) {
      const reg = generateRegistrationCode();
      expect(reg.length).toBe(REG_CODE_LENGTH);
      for (const ch of reg) {
        expect(REG_CODE_ALPHABET.includes(ch)).toBe(true);
      }
      expect(/[A-Z]/.test(reg)).toBe(true);
      expect(/[0-9]/.test(reg)).toBe(true);
      expect(normalizeRegCode(reg)).toBe(reg);

      const emailCode = generateEmailVerificationCode();
      expect(emailCode.length).toBe(EMAIL_CODE_LENGTH);
      expect(/^[0-9]{6}$/.test(emailCode)).toBe(true);
      expect(normalizeEmailCode(emailCode)).toBe(emailCode);
      expect(isEmailCodeFormat(emailCode)).toBe(true);
    }

    for (const kind of REGISTRATION_KINDS) {
      expect(isManagementCode(kind)).toBe(
        kind === "ADMIN" || kind === "COORDINATOR",
      );
    }
  });

  it("hashCode is normalization-invariant and registrationCompletionProof enforces domain separation", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 32 }), (raw) => {
        const h1 = hashCode(raw);
        const h2 = hashCode(normalizeRegCode(raw));
        expect(h1).toBe(h2);
        expect(/^[0-9a-f]{64}$/.test(h1)).toBe(true);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const purposes = ["viewer", "invitation", "history", "crew"] as const;
    fc.assert(
      fc.property(
        safeIdArb(1, 24),
        hexStringArb(64),
        boundedDateArb,
        (id, codeHash, verifiedAt) => {
          const proofs = purposes.map((purpose) =>
            registrationCompletionProof(purpose, id, codeHash, verifiedAt),
          );
          expect(new Set(proofs).size).toBe(purposes.length);
          for (const p of proofs) {
            expect(/^[0-9a-f]{64}$/.test(p)).toBe(true);
          }

          const later = new Date(verifiedAt.getTime() + 1);
          expect(
            registrationCompletionProof("invitation", id, codeHash, verifiedAt),
          ).not.toBe(
            registrationCompletionProof("invitation", id, codeHash, later),
          );
          expect(
            registrationCompletionProof("invitation", id, codeHash, verifiedAt),
          ).not.toBe(
            registrationCompletionProof(
              "invitation",
              `${id}x`,
              codeHash,
              verifiedAt,
            ),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("pending 2FA cookie round-trips, extracts from Cookie headers, and fails closed on tamper/bounds/length", () => {
    const validPayloadArb = fc
      .record({
        userId: safeIdArb(1, 32),
        sessionVersion: fc.integer({ min: 0, max: 100_000 }),
        codeRowId: safeIdArb(1, 32),
        issuedAt: fc.integer({ min: 1_700_000_000_000, max: 2_000_000_000_000 }),
        lifetimeOffset: fc.integer({
          min: 1_000,
          max: PENDING_2FA_MAX_LIFETIME_MS,
        }),
        resendCount: fc.integer({ min: 0, max: PENDING_2FA_MAX_RESENDS }),
      })
      .map(({ lifetimeOffset, ...rest }): PendingTwoFactorPayload => ({
        ...rest,
        expiresAt: rest.issuedAt + lifetimeOffset,
      }));

    fc.assert(
      fc.property(
        validPayloadArb,
        safeIdArb(1, 12),
        (payload, otherVal) => {
          const raw = serializePendingTwoFactorCookie(payload);
          expect(raw.length).toBeLessThanOrEqual(2048);

          const midNow = payload.issuedAt + 1;
          expect(parsePendingTwoFactorCookie(raw, midNow)).toEqual(payload);

          // Header extraction (raw and URI-encoded)
          const header = `theme=${otherVal}; ${PENDING_2FA_COOKIE}=${encodeURIComponent(raw)}; foo=bar`;
          expect(extractPendingTwoFactorFromHeader(header)).toBe(raw);

          // Expired at or after expiresAt
          expect(parsePendingTwoFactorCookie(raw, payload.expiresAt)).toBeNull();
          expect(
            parsePendingTwoFactorCookie(raw, payload.expiresAt + 1),
          ).toBeNull();

          // Tamper with payload or signature
          const dot = raw.indexOf(".");
          const encoded = raw.slice(0, dot);
          const sig = raw.slice(dot + 1);
          const flippedSigChar = sig.startsWith("A") ? "B" : "A";
          expect(
            parsePendingTwoFactorCookie(
              `${encoded}.${flippedSigChar}${sig.slice(1)}`,
              midNow,
            ),
          ).toBeNull();

          const forgedEncoded = Buffer.from(
            JSON.stringify({ ...payload, userId: `${payload.userId}-x` }),
            "utf8",
          ).toString("base64url");
          expect(
            parsePendingTwoFactorCookie(`${forgedEncoded}.${sig}`, midNow),
          ).toBeNull();

          // Exceeds absolute lifetime cap
          const overLifetime = serializePendingTwoFactorCookie({
            ...payload,
            expiresAt: payload.issuedAt + PENDING_2FA_MAX_LIFETIME_MS + 1,
          });
          expect(parsePendingTwoFactorCookie(overLifetime, midNow)).toBeNull();

          // Exceeds resend cap
          const overResends = serializePendingTwoFactorCookie({
            ...payload,
            resendCount: PENDING_2FA_MAX_RESENDS + 1,
          });
          expect(parsePendingTwoFactorCookie(overResends, midNow)).toBeNull();

          // Length > 2048 rejected even with valid signature
          const oversized = serializePendingTwoFactorCookie({
            ...payload,
            userId: "u".repeat(1600),
          });
          expect(oversized.length).toBeGreaterThan(2048);
          expect(parsePendingTwoFactorCookie(oversized, midNow)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("unsubscribe and request-appeal tokens round-trip, enforce expiry, reject cross-purpose use, and reject non-canonical base64url", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 64),
        boundedDateArb,
        fc.constantFrom(1 as const, 2 as const, 3 as const),
        (id, issuedDate, bitDelta) => {
          const nowMs = issuedDate.getTime();

          // Unsubscribe token round-trip & expiry
          const unsubToken = createUnsubscribeToken(id, nowMs);
          expect(verifyUnsubscribeToken(unsubToken, nowMs)).toBe(id);
          const unsubExpiryMs =
            (Math.floor(nowMs / 1000) + UNSUBSCRIBE_TTL_SECONDS) * 1000;
          expect(verifyUnsubscribeToken(unsubToken, unsubExpiryMs)).toBeNull();

          // Request appeal token round-trip & expiry
          const appealToken = requestAppealToken(id, issuedDate);
          expect(verifyRequestAppealToken(appealToken, nowMs)).toBe(id);
          const appealExpiryMs =
            Math.floor((nowMs + REQUEST_APPEAL_TTL_MS) / 1000) * 1000;
          expect(
            verifyRequestAppealToken(appealToken, appealExpiryMs),
          ).toBeNull();

          // Cross-purpose rejection
          expect(verifyRequestAppealToken(unsubToken, nowMs)).toBeNull();
          expect(verifyUnsubscribeToken(appealToken, nowMs)).toBeNull();

          // Canonical base64url non-malleability (identical decoded 32 bytes, different trailing char)
          const unsubLastDot = unsubToken.lastIndexOf(".");
          const unsubMalleated = `${unsubToken.slice(0, unsubLastDot + 1)}${makeNonCanonicalBase64Url43(unsubToken.slice(unsubLastDot + 1), bitDelta)}`;
          expect(unsubMalleated).not.toBe(unsubToken);
          expect(verifyUnsubscribeToken(unsubMalleated, nowMs)).toBeNull();

          const appealLastDot = appealToken.lastIndexOf(".");
          const appealMalleated = `${appealToken.slice(0, appealLastDot + 1)}${makeNonCanonicalBase64Url43(appealToken.slice(appealLastDot + 1), bitDelta)}`;
          expect(appealMalleated).not.toBe(appealToken);
          expect(verifyRequestAppealToken(appealMalleated, nowMs)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("request-appeal tokens invalidate after AUTH_SECRET rotation, fail closed on missing secret, and reject invalid IDs", () => {
    const created = new Date("2026-10-01T00:00:00.000Z");
    try {
      vi.stubEnv("AUTH_SECRET", "synthetic-appeal-secret-v1");
      const token = requestAppealToken("notice_123", created);
      expect(verifyRequestAppealToken(token, created.getTime())).toBe(
        "notice_123",
      );

      // Secret rotation invalidates previously issued tokens and changes newly issued tokens.
      vi.stubEnv("AUTH_SECRET", "synthetic-appeal-secret-v2");
      expect(verifyRequestAppealToken(token, created.getTime())).toBeNull();
      expect(requestAppealToken("notice_123", created)).not.toBe(token);

      // Missing/blank AUTH_SECRET fails closed on both issue and verify.
      for (const missing of [undefined, "", "   "]) {
        vi.stubEnv("AUTH_SECRET", missing);
        expect(() => requestAppealToken("notice_123", created)).toThrow(
          "Configure AUTH_SECRET",
        );
        expect(() =>
          verifyRequestAppealToken(token, created.getTime()),
        ).toThrow("Configure AUTH_SECRET");
      }

      // Invalid notice IDs are rejected before signing.
      vi.stubEnv("AUTH_SECRET", "synthetic-appeal-secret-v1");
      for (const badId of [
        "",
        "email@example.test",
        "../notice",
        "bad.id",
        "notice\n123",
        "a".repeat(129),
      ]) {
        expect(() => requestAppealToken(badId, created)).toThrow(
          "Invalid request notice identifier",
        );
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// ===========================================================================
// Cluster 3: Password contract, timing-safe equality, scrypt & confirmation budget
// ===========================================================================

describe("Cluster 3: Password contract, timing-safe equality, scrypt & confirmation budget (6a61b7ecb, 15f584305, 731adebba / #239)", () => {
  it("newPasswordLengthError enforces exact [min, 1024] boundaries", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 32 }),
        fc.integer({ min: 0, max: PASSWORD_MAX_LENGTH + 40 }),
        (minLen, len) => {
          const password = "p".repeat(len);
          const err = newPasswordLengthError(password, minLen);
          if (len < minLen || len > PASSWORD_MAX_LENGTH) {
            expect(err).not.toBeNull();
          } else {
            expect(err).toBeNull();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
    expect(newPasswordLengthError("x".repeat(NEW_PASSWORD_MIN_LENGTH - 1))).not.toBeNull();
    expect(newPasswordLengthError("x".repeat(NEW_PASSWORD_MIN_LENGTH))).toBeNull();
    expect(newPasswordLengthError("x".repeat(PASSWORD_MAX_LENGTH))).toBeNull();
    expect(newPasswordLengthError("x".repeat(PASSWORD_MAX_LENGTH + 1))).not.toBeNull();
  });

  it("hashesEqual agrees with strict string equality across multi-byte UTF-8 without throwing", () => {
    const unicodeUnitArb = fc.constantFrom(
      "a",
      "b",
      "0",
      "é",
      "ñ",
      "中",
      "文",
      "🚀",
      "🔒",
      "\n",
    );
    const utf8StrArb = fc.string({
      unit: unicodeUnitArb,
      minLength: 0,
      maxLength: 32,
    });

    fc.assert(
      fc.property(utf8StrArb, utf8StrArb, (a, b) => {
        expect(hashesEqual(a, b)).toBe(a === b);
        expect(hashesEqual(a, a)).toBe(true);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("hashPassword/verifyPassword round-trip, reject >1024 immediately, and reject malformed hashes", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 64 }),
        fc.string({ minLength: 1, maxLength: 64 }),
        (pw, other) => {
          const stored = hashPassword(pw);
          expect(verifyPassword(pw, stored)).toBe(true);
          if (other !== pw) {
            expect(verifyPassword(other, stored)).toBe(false);
          }
        },
      ),
      { numRuns: 8 },
    );

    const referenceHash = hashPassword("reference-password-for-bounds");

    // > 1024 returns false immediately without invoking scrypt
    fc.assert(
      fc.property(
        fc.integer({ min: PASSWORD_MAX_LENGTH + 1, max: PASSWORD_MAX_LENGTH + 500 }),
        (len) => {
          expect(verifyPassword("a".repeat(len), referenceHash)).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Malformed stored hashes (missing scheme/salt/hash) return false without throwing
    const malformedFastArb = fc.oneof(
      fc.constantFrom("", "scrypt$$", "scrypt$salt$", "scrypt$$hash", "argon2$aa$bb"),
      safeIdArb(1, 40).filter((s) => !s.startsWith("scrypt$")),
    );
    fc.assert(
      fc.property(malformedFastArb, (badStored) => {
        expect(verifyPassword("any-password", badStored)).toBe(false);
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // Truncated hex hash with scrypt scheme also returns false without timingSafeEqual throwing
    fc.assert(
      fc.property(hexStringArb(16), hexStringArb(10), (salt, shortHex) => {
        expect(verifyPassword("pw", `scrypt$${salt}$${shortHex}`)).toBe(false);
      }),
      { numRuns: 8 },
    );
  });

  it("verifyPasswordConfirmation enforces BAD_REQUEST without spending budget and strict 10-attempt per-user isolation", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 20),
        safeIdArb(1, 20),
        fc.integer({ min: 1, max: 5 }),
        (userA, rawUserB, invalidCount) => {
          const userB = rawUserB === userA ? `${rawUserB}_other` : rawUserB;
          resetRateLimitsForTest("authenticated");

          // Empty or >1024 throws BAD_REQUEST and never consumes budget
          for (let i = 0; i < invalidCount; i++) {
            let errEmpty: unknown;
            try {
              verifyPasswordConfirmation(userA, "", null);
            } catch (e) {
              errEmpty = e;
            }
            expect(errEmpty).toBeInstanceOf(TRPCError);
            expect((errEmpty as TRPCError).code).toBe("BAD_REQUEST");

            let errLong: unknown;
            try {
              verifyPasswordConfirmation(
                userA,
                "x".repeat(PASSWORD_MAX_LENGTH + 1),
                null,
              );
            } catch (e) {
              errLong = e;
            }
            expect(errLong).toBeInstanceOf(TRPCError);
            expect((errLong as TRPCError).code).toBe("BAD_REQUEST");
          }

          // Exactly 10 attempts allowed for userA
          for (let i = 0; i < PASSWORD_CONFIRMATION_MAX_ATTEMPTS; i++) {
            expect(verifyPasswordConfirmation(userA, "attempt", null)).toBe(
              false,
            );
          }

          // 11th attempt throws TOO_MANY_REQUESTS
          let errLimited: unknown;
          try {
            verifyPasswordConfirmation(userA, "attempt", null);
          } catch (e) {
            errLimited = e;
          }
          expect(errLimited).toBeInstanceOf(TRPCError);
          expect((errLimited as TRPCError).code).toBe("TOO_MANY_REQUESTS");

          // Distinct userB retains its full independent budget
          expect(verifyPasswordConfirmation(userB, "attempt", null)).toBe(
            false,
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("verifyPasswordConfirmationAsync enforces BAD_REQUEST without spending budget and strict 10-attempt per-user isolation (#1061)", async () => {
    await fc.assert(
      fc.asyncProperty(
        safeIdArb(1, 20),
        safeIdArb(1, 20),
        fc.integer({ min: 1, max: 4 }),
        async (userA, rawUserB, invalidCount) => {
          const userB = rawUserB === userA ? `${rawUserB}_other` : rawUserB;
          resetRateLimitsForTest("authenticated");

          for (let i = 0; i < invalidCount; i++) {
            await expect(
              verifyPasswordConfirmationAsync(userA, "", null),
            ).rejects.toMatchObject({ code: "BAD_REQUEST" });
            await expect(
              verifyPasswordConfirmationAsync(
                userA,
                "x".repeat(PASSWORD_MAX_LENGTH + 1),
                null,
              ),
            ).rejects.toMatchObject({ code: "BAD_REQUEST" });
          }

          for (let i = 0; i < PASSWORD_CONFIRMATION_MAX_ATTEMPTS; i++) {
            expect(
              await verifyPasswordConfirmationAsync(userA, "attempt", null),
            ).toBe(false);
          }

          await expect(
            verifyPasswordConfirmationAsync(userA, "attempt", null),
          ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });

          expect(
            await verifyPasswordConfirmationAsync(userB, "attempt", null),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("evaluateScheduleEventsAccess matches live-account 401/403/ok gates across all restricted states (#1050)", () => {
    fc.assert(
      fc.property(
        fc.record({
          userPresent: fc.boolean(),
          sessionVersion: fc.integer({ min: 0, max: 5 }),
          tokenSessionVersion: fc.oneof(
            fc.integer({ min: 0, max: 5 }),
            fc.constant(undefined),
            fc.constant(-1),
            fc.constant("bad"),
          ),
          requireSessionVersion: fc.boolean(),
          historyAccessRevision: fc.integer({ min: 0, max: 4 }),
          tokenHistoryRevision: fc.oneof(
            fc.integer({ min: 0, max: 4 }),
            fc.constant(undefined),
            fc.constant(-1),
          ),
          merged: fc.boolean(),
          voided: fc.boolean(),
          suspended: fc.boolean(),
          mustChangePassword: fc.boolean(),
          emailVerified: fc.boolean(),
          role: fc.constantFrom(
            "HEAD",
            "ADMIN",
            "COORDINATOR",
            "TUTOR",
            "CREW",
            "STUDENT",
            "VIEWER",
          ),
          hasTutor: fc.boolean(),
          tutorAccessRevoked: fc.boolean(),
          tutorStatus: fc.constantFrom("ACTIVE", "OPTED_OUT", "ARCHIVED", null),
          tuteeMember: fc.boolean(),
          departureReason: fc.constantFrom(
            null,
            "GRADUATED",
            "TRANSFERRED",
          ),
        }),
        (s) => {
          const user = s.userPresent
            ? {
                sessionVersion: s.sessionVersion,
                historyAccessRevision: s.historyAccessRevision,
                mergedIntoId: s.merged ? "survivor" : null,
                recoveryVoidedAt: s.voided ? new Date("2026-01-01T00:00:00Z") : null,
                suspendedAt: s.suspended ? new Date("2026-01-01T00:00:00Z") : null,
                mustChangePassword: s.mustChangePassword,
                emailVerifiedAt: s.emailVerified
                  ? new Date("2026-01-01T00:00:00Z")
                  : null,
                role: s.role,
                tutorId: s.hasTutor ? "tutor-1" : null,
                tutorAccessRevoked: s.tutorAccessRevoked,
                tutor: s.tutorStatus ? { status: s.tutorStatus } : null,
                tuteeMember: s.tuteeMember,
                schoolDeparture:
                  s.departureReason === null
                    ? null
                    : { reason: s.departureReason },
              }
            : null;
          const token = {
            sub: "user-1",
            sessionVersion: s.tokenSessionVersion,
            historyAccessRevision: s.tokenHistoryRevision,
          };

          const actual = evaluateScheduleEventsAccess(user, token, {
            requireSessionVersion: s.requireSessionVersion,
          });

          const tokenVerValid = s.requireSessionVersion
            ? Number.isSafeInteger(s.tokenSessionVersion)
            : s.tokenSessionVersion === undefined ||
              Number.isSafeInteger(s.tokenSessionVersion);
          const expectedHist = s.tokenHistoryRevision ?? 0;
          const histValid =
            Number.isSafeInteger(expectedHist) && expectedHist >= 0;
          const alive =
            tokenVerValid &&
            histValid &&
            user !== null &&
            !s.merged &&
            !s.voided &&
            (s.tokenSessionVersion === undefined ||
              s.sessionVersion === s.tokenSessionVersion) &&
            s.historyAccessRevision === expectedHist;
          const schedulingParticipant =
            (s.hasTutor && !s.tutorAccessRevoked && s.tutorStatus === "ACTIVE") ||
            s.tuteeMember;
          const eligible =
            !s.suspended &&
            !s.mustChangePassword &&
            s.emailVerified &&
            s.role !== "VIEWER" &&
            s.departureReason === null &&
            schedulingParticipant;

          const expected = !alive ? "unauthorized" : eligible ? "ok" : "forbidden";
          expect(actual).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ===========================================================================
// Cluster 4: Username policy, Latin name validation, legacy preservation & academics
// ===========================================================================

describe("Cluster 4: Username policy, Latin name validation, legacy preservation & academics (331c8e45a, 3f6165b9f, 5b21ddecb, f6da63877, 0260b6806)", () => {
  it("defaultUsername, usernameCandidates, usernameSlug & splitDisplayName uphold handle and token invariants", () => {
    const arbitraryNameArb = fc.string({
      unit: fc.constantFrom(
        ..."abcXYZ012345 éñü-_'李明 ".split(""),
      ),
      minLength: 0,
      maxLength: 80,
    });

    fc.assert(
      fc.property(
        arbitraryNameArb,
        arbitraryNameArb,
        fc.option(fc.integer({ min: 1990, max: 2099 }), { nil: null }),
        fc.option(arbitraryNameArb, { nil: undefined }),
        (first, last, gradYear, preferredLatin) => {
          const handle = defaultUsername(first, last, gradYear, preferredLatin);
          expect(handle.length).toBeGreaterThanOrEqual(1);
          expect(handle.length).toBeLessThanOrEqual(USERNAME_MAX_LENGTH);
          expect(/^[a-z0-9]+$/.test(handle)).toBe(true);
          expect(accountUsernameSchema.safeParse(handle).success).toBe(true);

          // usernameSlug is idempotent
          const slug = usernameSlug(first);
          expect(/^[a-z0-9]*$/.test(slug)).toBe(true);
          expect(usernameSlug(slug)).toBe(slug);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // First 30 candidates are pairwise distinct and schema-valid
    fc.assert(
      fc.property(arbitraryNameArb, (base) => {
        const gen = usernameCandidates(base);
        const seen = new Set<string>();
        for (let i = 0; i < 30; i++) {
          const next = gen.next();
          expect(next.done).toBe(false);
          const candidate = next.value as string;
          expect(candidate.length).toBeLessThanOrEqual(USERNAME_MAX_LENGTH);
          expect(/^[a-z0-9]+$/.test(candidate)).toBe(true);
          expect(accountUsernameSchema.safeParse(candidate).success).toBe(true);
          seen.add(candidate);
        }
        expect(seen.size).toBe(30);
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // splitDisplayName: single token never duplicates into lastName
    const tokenArb = fc.string({
      unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz李明-".split("")),
      minLength: 1,
      maxLength: 16,
    });
    fc.assert(
      fc.property(
        tokenArb,
        fc.array(tokenArb, { minLength: 1, maxLength: 3 }),
        (single, rest) => {
          const splitSingle = splitDisplayName(`  ${single}  `);
          expect(splitSingle.firstName).toBe(single);
          expect(splitSingle.lastName).toBe("");
          expect(splitSingle.englishName).toBe(single);

          const multi = splitDisplayName(` ${single}   ${rest.join("  ")} `);
          expect(multi.firstName).toBe(single);
          expect(multi.lastName).toBe(rest.join(" "));
          expect(multi.englishName).toBe([single, ...rest].join(" "));
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isLatinPrimaryName enforces NFC/NFD equivalence and rejects digits/non-Latin lookalikes; profilePolicySchema enforces unique sorted grades", () => {
    const latinWordArb = fc.string({
      unit: fc.constantFrom(
        ..."abcdeXYZéèêëñüöçÅÉ".split(""),
      ),
      minLength: 1,
      maxLength: 12,
    });
    const sepArb = fc.constantFrom(" ", "-", "'", "\u2019", "\u02bc");

    fc.assert(
      fc.property(
        fc.array(latinWordArb, { minLength: 1, maxLength: 3 }),
        sepArb,
        (words, sep) => {
          const composed = words.join(sep);
          expect(isLatinPrimaryName(composed.normalize("NFC"))).toBe(true);
          expect(isLatinPrimaryName(composed.normalize("NFD"))).toBe(true);
          expect(isLatinPrimaryName(composed.normalize("NFC"))).toBe(
            isLatinPrimaryName(composed.normalize("NFD")),
          );

          // Adding a digit or Cyrillic/Greek/CJK lookalike must reject
          expect(isLatinPrimaryName(`${composed}2`)).toBe(false);
          expect(isLatinPrimaryName(`${composed}\u0430`)).toBe(false); // Cyrillic 'а'
          expect(isLatinPrimaryName(`${composed}明`)).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // profilePolicySchema sorts unique grades strictly ascending and rejects duplicates/empty
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...ALL_GRADES), {
          minLength: 1,
          maxLength: 12,
        }),
        fc.boolean(),
        fc.boolean(),
        (grades, reqLatin, reqLegal) => {
          const parsed = profilePolicySchema.parse({
            requireLatinNames: reqLatin,
            requireLatinLegalNames: reqLegal,
            offeredGrades: grades,
          });
          expect(parsed.offeredGrades.length).toBe(grades.length);
          expect(canonicalOfferedGrades(grades)).toEqual(parsed.offeredGrades);
          for (let i = 1; i < parsed.offeredGrades.length; i++) {
            const prev = parsed.offeredGrades[i - 1] ?? 0;
            const cur = parsed.offeredGrades[i] ?? 0;
            expect(cur).toBeGreaterThan(prev);
          }

          // Duplicating an element fails
          const firstGrade = grades[0] ?? 1;
          const dupResult = profilePolicySchema.safeParse({
            requireLatinNames: reqLatin,
            requireLatinLegalNames: reqLegal,
            offeredGrades: [...grades, firstGrade],
          });
          expect(dupResult.success).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("unsplitLegacyName, preservesLegacyName, and personNameEdit preserve legacy identity only on untouched Latin fields", () => {
    const nonEmptyTextArb = safeIdArb(1, 20);

    fc.assert(
      fc.property(
        nonEmptyTextArb,
        nonEmptyTextArb,
        nonEmptyTextArb,
        (legacy, username, altEdit) => {
          // Structured non-null part clears legacy
          expect(
            unsplitLegacyName({
              firstName: "",
              lastName: null,
              preferredName: null,
              legacyName: legacy,
              name: legacy,
            }),
          ).toBeNull();
          expect(
            unsplitLegacyName({
              firstName: null,
              lastName: null,
              preferredName: "",
              legacyName: legacy,
            }),
          ).toBeNull();

          // name === username is NOT legacy
          expect(
            unsplitLegacyName({
              firstName: null,
              lastName: null,
              preferredName: null,
              username,
              name: username,
            }),
          ).toBeNull();

          // Explicit legacyName: null is never inferred from name
          expect(
            unsplitLegacyName({
              firstName: null,
              lastName: null,
              preferredName: null,
              legacyName: null,
              name: `${username}_display`,
              username,
            }),
          ).toBeNull();

          // Editing alternativeNames alone preserves legacy identity
          const original: PersonNameDraft = {
            firstName: "",
            lastName: "",
            preferredName: "",
            alternativeNames: "",
          };
          const altOnly: PersonNameDraft = {
            ...original,
            alternativeNames: altEdit,
          };
          expect(preservesLegacyName(altOnly, original, legacy)).toBe(true);
          const preservedEdit = personNameEdit(altOnly, original, legacy);
          expect(preservedEdit.preserved).toBe(true);
          expect(preservedEdit.name).toBe(legacy);
          expect(preservedEdit.fields).toEqual({ alternativeNames: altEdit });

          // Editing any Latin field clears preservation
          const withFirst: PersonNameDraft = {
            ...altOnly,
            firstName: "Alice",
          };
          expect(preservesLegacyName(withFirst, original, legacy)).toBe(false);
          const structuredEdit = personNameEdit(withFirst, original, legacy);
          expect(structuredEdit.preserved).toBe(false);
          expect(structuredEdit.name).toBe(fullPersonName(withFirst));
          expect(structuredEdit.fields).toEqual(withFirst);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("nameFieldPolicies is total, normalizeNewNames is idempotent and clears hidden fields, and hasDisplayableName never leaks hidden values", () => {
    fc.assert(
      fc.property(fc.anything(), (stored) => {
        const policies = nameFieldPolicies(stored);
        for (const role of NAME_ACCOUNT_TYPES) {
          for (const key of NAME_FIELD_KEYS) {
            expect(fieldStateSchema.safeParse(policies[role][key]).success).toBe(
              true,
            );
          }
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const draftArb: fc.Arbitrary<PersonNameDraft> = fc.record({
      firstName: fc.string({ maxLength: 16 }),
      lastName: fc.string({ maxLength: 16 }),
      preferredName: fc.string({ maxLength: 16 }),
      alternativeNames: fc.string({ maxLength: 16 }),
    });

    fc.assert(
      fc.property(
        draftArb,
        draftArb,
        nameFieldStatesArb,
        fc.boolean(),
        fc.boolean(),
        (draft, altDraft, states, usePref, showAlt) => {
          const normalized = normalizeNewNames(draft, states);
          expect(normalizeNewNames(normalized, states)).toEqual(normalized);
          for (const key of NAME_FIELD_KEYS) {
            if (states[key] === "hidden") {
              expect(normalized[key]).toBe("");
            } else {
              expect(normalized[key]).toBe(draft[key].trim());
            }
          }

          // Mutating ONLY hidden fields never changes hasDisplayableName
          const hiddenMutated: PersonNameDraft = {
            firstName:
              states.firstName === "hidden"
                ? altDraft.firstName
                : draft.firstName,
            lastName:
              states.lastName === "hidden" ? altDraft.lastName : draft.lastName,
            preferredName:
              states.preferredName === "hidden"
                ? altDraft.preferredName
                : draft.preferredName,
            alternativeNames:
              states.alternativeNames === "hidden"
                ? altDraft.alternativeNames
                : draft.alternativeNames,
          };
          expect(
            hasDisplayableName(draft, states, usePref, showAlt),
          ).toBe(hasDisplayableName(hiddenMutated, states, usePref, showAlt));
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // All-hidden policy yields false even with legacyIdentity
    const allHidden: NameFieldStates = {
      firstName: "hidden",
      lastName: "hidden",
      preferredName: "hidden",
      alternativeNames: "hidden",
    };
    expect(
      hasDisplayableName(
        {
          firstName: "Alice",
          lastName: "Chen",
          preferredName: "Ali",
          alternativeNames: "陈",
          legacyIdentity: true,
          legacyName: "Alice Chen",
        },
        allHidden,
        true,
        true,
      ),
    ).toBe(false);
  });

  it("normalizeGrade, academicInput, academicSummary & needsAcademicConfirmationForParticipation hold academic invariants", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.constantFrom("", "G", "g", "Grade ", "grade "),
        (grade, prefix) => {
          const res = normalizeGrade(` ${prefix}${grade} `);
          expect(res.gradeLevel).toBe(grade);
          expect(res.rawGrade).toBe(`${prefix}${grade}`.trim());
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.constantFrom("Year 10", "IB2", "0", "13", "G0", "G13", "Form 5"),
        (otherSystem) => {
          const res = normalizeGrade(` ${otherSystem} `);
          expect(res.gradeLevel).toBeNull();
          expect(res.rawGrade).toBe(otherSystem);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // academicInput validation + academicSummary graduation year from profile.schoolYear (not currentSchoolYear)
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        schoolYearArb,
        schoolYearArb,
        fc.option(boundedDateArb, { nil: null }),
        fc.boolean(),
        (grade, profileYear, currentYear, confirmedAt, reconfirmRequired) => {
          expect(
            academicInput.safeParse({
              status: "REPORTED",
              gradeLevel: grade,
              schoolYear: profileYear,
              expectedProfileVersion: 0,
            }).success,
          ).toBe(true);

          expect(
            academicInput.safeParse({
              status: "REPORTED",
              gradeLevel: null,
              schoolYear: profileYear,
              expectedProfileVersion: 0,
            }).success,
          ).toBe(false);

          expect(
            academicInput.safeParse({
              status: "GRADUATED",
              gradeLevel: grade,
              schoolYear: profileYear,
              expectedProfileVersion: 0,
            }).success,
          ).toBe(false);

          const record: AcademicRecord = {
            status: "REPORTED",
            gradeLevel: grade,
            rawGrade: `G${grade}`,
            schoolYear: profileYear,
            confirmedAt,
            reconfirmRequired,
          };
          const summary = academicSummary(record, currentYear);
          expect(summary.expectedGraduationYear).toBe(
            graduationYear(grade, profileYear),
          );
          expect(needsAcademicConfirmationForParticipation(summary)).toBe(
            summary.needsConfirmation,
          );

          // UNKNOWN without gradeLevel never requires confirmation for participation
          const unknownSummary = academicSummary(
            {
              status: "UNKNOWN",
              gradeLevel: null,
              rawGrade: null,
              schoolYear: null,
              confirmedAt: null,
              reconfirmRequired: true,
            },
            currentYear,
          );
          expect(unknownSummary.needsConfirmation).toBe(true);
          expect(
            needsAcademicConfirmationForParticipation(unknownSummary),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ===========================================================================
// Cluster 5: Signup windows, public transition state machine, signup fields & student answers
// ===========================================================================

describe("Cluster 5: Signup windows, public transition state machine, signup fields & student answers (1e1a6836f, 3aeb67a9d, 70bf6a585, 5b1e0b095, 4265e3e56, 57adc9228)", () => {
  it("isSignupWindowOpen & signupCountdown satisfy exact ceiling-seconds identity and monotonicity", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        boundedDateArb,
        fc.integer({ min: 0, max: 1_000_000 }),
        (opensAt, now1, deltaMs) => {
          const now2 = new Date(now1.getTime() + deltaMs);

          expect(isSignupWindowOpen(null, now1)).toBe(true);
          expect(isSignupWindowOpen(undefined, now1)).toBe(true);
          expect(isSignupWindowOpen(opensAt, now1)).toBe(
            opensAt.getTime() <= now1.getTime(),
          );
          if (isSignupWindowOpen(opensAt, now1)) {
            expect(isSignupWindowOpen(opensAt, now2)).toBe(true);
          }

          const c1 = signupCountdown(opensAt, now1);
          const c2 = signupCountdown(opensAt, now2);
          const total1 =
            c1.days * 86_400 + c1.hours * 3_600 + c1.minutes * 60 + c1.seconds;
          const total2 =
            c2.days * 86_400 + c2.hours * 3_600 + c2.minutes * 60 + c2.seconds;
          const expected1 = Math.max(
            0,
            Math.ceil((opensAt.getTime() - now1.getTime()) / 1_000),
          );

          expect(total1).toBe(expected1);
          expect(c1.hours).toBeGreaterThanOrEqual(0);
          expect(c1.hours).toBeLessThan(24);
          expect(c1.minutes).toBeGreaterThanOrEqual(0);
          expect(c1.minutes).toBeLessThan(60);
          expect(c1.seconds).toBeGreaterThanOrEqual(0);
          expect(c1.seconds).toBeLessThan(60);
          expect(total1).toBeGreaterThanOrEqual(total2);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("publicSignupView enforces open dominance, !preparationValid => needsReview & opensAt=null, no false scheduled, and instant retention", () => {
    const baseMs = Date.UTC(2026, 8, 1, 12, 0, 0);
    const offsetDateStrArb = fc
      .integer({ min: -86_400_000, max: 86_400_000 })
      .map((offset) => new Date(baseMs + offset).toISOString());

    const refreshArb = fc.option(
      fc.record({
        executeAt: offsetDateStrArb,
        state: fc.constantFrom(
          "SCHEDULED" as const,
          "COMPLETED" as const,
          "CANCELLED" as const,
          "BLOCKED" as const,
          "FAILED" as const,
        ),
        valid: fc.boolean(),
      }),
      { nil: null },
    );

    const nextArb = fc.option(
      fc.record({
        label: fc.constant("2026–27 Q2"),
        opensAt: fc.option(offsetDateStrArb, { nil: null }),
        closesAt: fc.option(offsetDateStrArb, { nil: null }),
        enabled: fc.boolean(),
        previewUrl: fc.option(fc.constant("https://preview.example/form"), {
          nil: null,
        }),
        preparationValid: fc.boolean(),
        refresh: refreshArb,
      }),
      { nil: null },
    );

    const windowArb: fc.Arbitrary<RecruitmentWindow> = fc.record({
      enabled: fc.boolean(),
      opensAt: fc.option(offsetDateStrArb, { nil: null }),
      closesAt: fc.option(offsetDateStrArb, { nil: null }),
      previewUrl: fc.option(fc.constant("https://preview.example/cur"), {
        nil: null,
      }),
    });

    fc.assert(
      fc.property(windowArb, nextArb, (curWindow, next) => {
        const data: PublicSignupTransition = {
          serverNow: new Date(baseMs).toISOString(),
          timeZone: "UTC",
          current: {
            termId: "term-1",
            label: "2026–27 Q1",
            kind: "quarter",
            window: curWindow,
          },
          next,
        };
        const view = publicSignupView(data, baseMs);
        const curStatus = recruitmentStatus(curWindow, baseMs);

        // Current open dominance
        if (curStatus === "open") {
          expect(view).toEqual({
            label: "2026–27 Q1",
            next: false,
            state: "open",
            opensAt: null,
            previewUrl: null,
          });
          return;
        }

        if (curStatus === "scheduled" && curWindow.opensAt) {
          expect(view.state).toBe("currentScheduled");
          expect(view.next).toBe(false);
          return;
        }

        if (!next) {
          expect(view.state).toBe("closed");
          return;
        }

        // !preparationValid => needsReview && opensAt === null
        if (!next.preparationValid) {
          expect(view.state).toBe("needsReview");
          expect(view.opensAt).toBeNull();
          return;
        }

        // Configured instant retention for valid target-bound next
        expect(view.opensAt).toBe(next.opensAt);

        // FAILED refresh always classifies as needsReview regardless of valid flag (issue #1188 / #1190)
        if (next.refresh?.state === "FAILED") {
          expect(view.state).toBe("needsReview");
        }

        // SCHEDULED refresh with executeAt > opensAt must never claim pendingActivation while now < executeAt
        if (
          next.refresh?.state === "SCHEDULED" &&
          next.opensAt !== null &&
          new Date(next.refresh.executeAt).getTime() >
            new Date(next.opensAt).getTime() &&
          baseMs < new Date(next.refresh.executeAt).getTime()
        ) {
          expect(view.state).not.toBe("pendingActivation");
        }

        // No false "scheduled" claim
        if (view.state === "scheduled") {
          expect(next.enabled).toBe(true);
          expect(next.opensAt).not.toBeNull();
          expect(next.refresh?.state).toBe("SCHEDULED");
          expect(next.refresh?.valid).toBe(true);
          const opening = new Date(next.opensAt!).getTime();
          const execAt = new Date(next.refresh!.executeAt).getTime();
          expect(baseMs).toBeLessThan(opening);
          expect(baseMs).toBeLessThan(execAt);
          expect(execAt).toBeLessThanOrEqual(opening);
          if (next.closesAt) {
            expect(opening).toBeLessThan(new Date(next.closesAt).getTime());
          }
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Targeted invariants for FAILED refresh (valid true/false) and SCHEDULED executeAt > opensAt
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.option(offsetDateStrArb, { nil: null }),
        fc.option(offsetDateStrArb, { nil: null }),
        offsetDateStrArb,
        (valid, enabled, preparationValid, opensAt, closesAt, executeAt) => {
          const view = publicSignupView(
            {
              serverNow: new Date(baseMs).toISOString(),
              timeZone: "UTC",
              current: null,
              next: {
                label: "2026–27 Q2",
                opensAt,
                closesAt,
                enabled,
                previewUrl: null,
                preparationValid,
                refresh: { executeAt, state: "FAILED", valid },
              },
            },
            baseMs,
          );
          expect(view.state).toBe("needsReview");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc
          .integer({ min: 1_000, max: 86_400_000 })
          .chain((gapMs) =>
            fc.tuple(
              fc.constant(gapMs),
              fc.integer({ min: -gapMs, max: gapMs - 1 }),
              fc.integer({ min: 1_000, max: 86_400_000 }),
            ),
          ),
        ([gapMs, nowOffsetFromOpening, closeAfterExecMs]) => {
          const openingMs = baseMs;
          const executeAtMs = openingMs + gapMs;
          const closesAtMs = executeAtMs + closeAfterExecMs;
          const baseTransition: PublicSignupTransition = {
            serverNow: new Date(openingMs).toISOString(),
            timeZone: "UTC",
            current: null,
            next: {
              label: "2026–27 Q2",
              opensAt: new Date(openingMs).toISOString(),
              closesAt: new Date(closesAtMs).toISOString(),
              enabled: true,
              previewUrl: null,
              preparationValid: true,
              refresh: {
                executeAt: new Date(executeAtMs).toISOString(),
                state: "SCHEDULED",
                valid: true,
              },
            },
          };

          // Both arbitrary now < executeAt (including opensAt <= now < executeAt) and exact now === opensAt
          for (const nowMs of [openingMs + nowOffsetFromOpening, openingMs]) {
            const view = publicSignupView(
              { ...baseTransition, serverNow: new Date(nowMs).toISOString() },
              nowMs,
            );
            expect(view.state).not.toBe("pendingActivation");
            expect(view.state).toBe("needsReview");
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("resolvePublicTransitionSchedule ignores prior-target terminal schedules while preserving same-target CANCELLED and unresolved mismatches (#1008)", () => {
    const yearArb = fc.constantFrom("25-26", "26-27", "27-28");
    const quarterArb = fc.constantFrom("Q1", "Q2", "Q3", "Q4");
    const stateArb = fc.constantFrom<PublicRefreshScheduleState>(
      "SCHEDULED",
      "COMPLETED",
      "CANCELLED",
      "BLOCKED",
      "FAILED",
    );
    const baseMs = Date.UTC(2026, 10, 1, 12, 0, 0);

    fc.assert(
      fc.property(
        yearArb,
        quarterArb,
        yearArb,
        quarterArb,
        fc.boolean(),
        stateArb,
        fc.boolean(),
        fc.integer({ min: -86_400_000, max: 86_400_000 }),
        (
          targetYear,
          targetQuarter,
          schedYear,
          schedQuarter,
          semesterMode,
          state,
          valid,
          offsetMs,
        ) => {
          const executeAt = new Date(baseMs + offsetMs);
          const resolved = resolvePublicTransitionSchedule(
            {
              destinationSchoolYear: schedYear,
              destinationQuarter: schedQuarter,
              semesterMode,
              executeAt,
              state,
              valid,
            },
            {
              destinationSchoolYear: targetYear,
              destinationQuarter: targetQuarter,
            },
          );
          const matchesTarget =
            schedYear === targetYear &&
            schedQuarter === targetQuarter &&
            !semesterMode;
          const terminal = state === "CANCELLED" || state === "COMPLETED";

          if (!matchesTarget && terminal) {
            expect(resolved).toEqual({ matchesSchedule: true, refresh: null });
          } else {
            expect(resolved.matchesSchedule).toBe(matchesTarget);
            expect(resolved.refresh).toEqual({
              executeAt: executeAt.toISOString(),
              state,
              valid,
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("earliestFutureRecruitmentOpening is symmetric across tutee/tutor, respects explicit null clears, and picks the minimum strictly-future opening (#1008)", () => {
    const baseMs = Date.UTC(2026, 10, 1, 12, 0, 0);
    const instantArb = fc.option(
      fc
        .integer({ min: -86_400_000, max: 86_400_000 })
        .map((offset) => new Date(baseMs + offset)),
      { nil: null },
    );
    const prepArb = fc.option(fc.record({ opensAt: instantArb }), {
      nil: null,
    });
    const destArb = fc.option(
      fc.record({
        tutee: fc.record({ opensAt: instantArb }),
        tutor: fc.record({ opensAt: instantArb }),
      }),
      { nil: null },
    );

    fc.assert(
      fc.property(prepArb, prepArb, destArb, (tuteePrep, tutorPrep, dest) => {
        const source = {
          preparations: { tutee: tuteePrep, tutor: tutorPrep },
          destination: dest,
        };
        const effTutee = effectiveNextRecruitmentOpening(source, "tutee");
        const effTutor = effectiveNextRecruitmentOpening(source, "tutor");

        // Explicit preparation (including opensAt: null) overrides destination
        expect(effTutee?.getTime() ?? null).toBe(
          (tuteePrep ? tuteePrep.opensAt : (dest?.tutee.opensAt ?? null))?.getTime() ??
            null,
        );
        expect(effTutor?.getTime() ?? null).toBe(
          (tutorPrep ? tutorPrep.opensAt : (dest?.tutor.opensAt ?? null))?.getTime() ??
            null,
        );

        const futureCandidates = [effTutee, effTutor].filter(
          (d): d is Date => d !== null && d.getTime() > baseMs,
        );
        const earliest = earliestFutureRecruitmentOpening(source, baseMs);
        if (futureCandidates.length === 0) {
          expect(earliest).toBeNull();
        } else {
          const minMs = Math.min(...futureCandidates.map((d) => d.getTime()));
          expect(earliest?.getTime()).toBe(minMs);
        }

        // Audience symmetry: swapping tutee and tutor produces the exact same bound
        const swapped = earliestFutureRecruitmentOpening(
          {
            preparations: { tutee: tutorPrep, tutor: tuteePrep },
            destination: dest
              ? { tutee: dest.tutor, tutor: dest.tutee }
              : null,
          },
          baseMs,
        );
        expect(swapped?.getTime() ?? null).toBe(earliest?.getTime() ?? null);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("signupSettings locks essential fields and preserves valid settings across partial-invalid input; normalizeTuteeFields & normalizeTutorSubject are idempotent; surveyInput lowercases email", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.anything(),
          fc.constant({
            tutee: {
              name: "hidden",
              email: "optional",
              firstSubject: "hidden",
              policy: "hidden",
            },
            tutor: {
              firstSubject: "hidden",
              policy: "optional",
              name: "hidden",
              email: "hidden",
            },
          }),
        ),
        (raw) => {
          const resolved = signupSettings(raw);
          for (const form of ["tutee", "tutor"] as const) {
            for (const field of SIGNUP_FIELDS[form]) {
              if (field.locked) {
                expect(resolved[form][field.key]).toBe("required");
              }
            }
          }
          expect(signupSettings(resolved)).toEqual(resolved);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Partial-invalid signupSettings preservation (issue #1189 / #1190):
    // invalid field values, unknown/legacy keys, prototype keys, or one invalid form
    // must never reset unrelated valid unlocked fields to defaults.
    const invalidFieldValueArb = fc.oneof(
      fc.constant("invalid-state"),
      fc.constant(""),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.constant([]),
      fc.constant({}),
    );
    const unlockedTuteeKeys = SIGNUP_FIELDS.tutee
      .filter((f) => !f.locked)
      .map((f) => f.key);
    const unlockedTutorKeys = SIGNUP_FIELDS.tutor
      .filter((f) => !f.locked)
      .map((f) => f.key);

    fc.assert(
      fc.property(
        fc.record(
          Object.fromEntries(
            unlockedTuteeKeys.map((k) => [k, fieldStateArb]),
          ) as Record<string, fc.Arbitrary<FieldState>>,
        ),
        fc.record(
          Object.fromEntries(
            unlockedTutorKeys.map((k) => [k, fieldStateArb]),
          ) as Record<string, fc.Arbitrary<FieldState>>,
        ),
        fc.integer({ min: 0, max: unlockedTuteeKeys.length - 1 }),
        fc.integer({ min: 0, max: unlockedTutorKeys.length - 1 }),
        invalidFieldValueArb,
        safeIdArb(3, 10),
        (
          tuteeValid,
          tutorValid,
          corruptTuteeIdx,
          corruptTutorIdx,
          badVal,
          unknownKey,
        ) => {
          const corruptTuteeKey = unlockedTuteeKeys[corruptTuteeIdx]!;
          const corruptTutorKey = unlockedTutorKeys[corruptTutorIdx]!;

          const rawTutee: Record<string, unknown> = {
            ...tuteeValid,
            name: "hidden",
            [corruptTuteeKey]: badVal,
            [`legacy_${unknownKey}`]: badVal,
          };
          Object.defineProperty(rawTutee, "__proto__", {
            value: "hidden",
            enumerable: true,
            configurable: true,
          });
          const rawTutor: Record<string, unknown> = {
            ...tutorValid,
            policy: "optional",
            [corruptTutorKey]: badVal,
            [`legacy_${unknownKey}`]: "required",
            constructor: "hidden",
          };

          const resolved = signupSettings({
            tutee: rawTutee,
            tutor: rawTutor,
            legacyForm: badVal,
          });

          for (const field of SIGNUP_FIELDS.tutee) {
            if (field.locked) {
              expect(resolved.tutee[field.key]).toBe("required");
            } else if (field.key === corruptTuteeKey) {
              expect(resolved.tutee[field.key]).toBe(field.initial);
            } else {
              expect(resolved.tutee[field.key]).toBe(tuteeValid[field.key]);
            }
          }
          for (const field of SIGNUP_FIELDS.tutor) {
            if (field.locked) {
              expect(resolved.tutor[field.key]).toBe("required");
            } else if (field.key === corruptTutorKey) {
              expect(resolved.tutor[field.key]).toBe(field.initial);
            } else {
              expect(resolved.tutor[field.key]).toBe(tutorValid[field.key]);
            }
          }
          expect(Object.keys(resolved.tutee)).toEqual(
            SIGNUP_FIELDS.tutee.map((f) => f.key),
          );
          expect(Object.keys(resolved.tutor)).toEqual(
            SIGNUP_FIELDS.tutor.map((f) => f.key),
          );

          // Invalid sibling form (e.g. tutee is non-object) still preserves valid tutor form
          const oneFormBroken = signupSettings({
            tutee: badVal,
            tutor: tutorValid,
          });
          for (const field of SIGNUP_FIELDS.tutor) {
            expect(oneFormBroken.tutor[field.key]).toBe(
              field.locked ? "required" : tutorValid[field.key],
            );
          }
          for (const field of SIGNUP_FIELDS.tutee) {
            expect(oneFormBroken.tutee[field.key]).toBe(
              field.locked ? "required" : field.initial,
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const tuteeSettingsArb: fc.Arbitrary<FieldSettings> = fc.record({
      gradeLevel: fieldStateArb,
      phone: fieldStateArb,
      preferredContact: fieldStateArb,
      secondSubject: fieldStateArb,
      availability: fieldStateArb,
      signatureName: fieldStateArb,
    });
    const tuteeFieldsArb: fc.Arbitrary<TuteeFields> = fc.record({
      gradeLevel: fc.option(fc.constant("G10"), { nil: undefined }),
      phone: fc.option(fc.constant("123456"), { nil: undefined }),
      preferredContact: fc.string({ maxLength: 16 }),
      secondChoiceId: fc.option(safeIdArb(1, 8), { nil: undefined }),
      slotIds: fc.array(safeIdArb(1, 8), { maxLength: 4 }),
      signatureName: fc.string({ maxLength: 16 }),
    });

    fc.assert(
      fc.property(tuteeFieldsArb, tuteeSettingsArb, (input, fields) => {
        const once = normalizeTuteeFields(input, fields);
        const twice = normalizeTuteeFields(once, fields);
        expect(twice).toEqual(once);
        if (fields.gradeLevel === "hidden") expect(once.gradeLevel).toBeUndefined();
        if (fields.phone === "hidden") expect(once.phone).toBeUndefined();
        if (fields.preferredContact === "hidden") expect(once.preferredContact).toBe("");
        if (fields.secondSubject === "hidden") expect(once.secondChoiceId).toBeUndefined();
        if (fields.availability === "hidden") expect(once.slotIds).toEqual([]);
        if (fields.signatureName === "hidden") expect(once.signatureName).toBe("");
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const tutorSettingsArb: fc.Arbitrary<FieldSettings> = fc.record({
      taken: fieldStateArb,
      hasApScore: fieldStateArb,
      selfStudied: fieldStateArb,
      grade: fieldStateArb,
      apScore: fieldStateArb,
      selfStudyNote: fieldStateArb,
    });
    const tutorSubjectArb: fc.Arbitrary<TutorSubjectFields> = fc.record({
      subjectId: safeIdArb(1, 8),
      taken: fc.option(fc.boolean(), { nil: undefined }),
      grade: fc.option(fc.constant("A"), { nil: undefined }),
      hasApScore: fc.option(fc.boolean(), { nil: undefined }),
      apScore: fc.option(fc.constant("5"), { nil: undefined }),
      selfStudied: fc.option(fc.boolean(), { nil: undefined }),
      selfStudyNote: fc.option(fc.constant("self-studied"), { nil: undefined }),
    });

    fc.assert(
      fc.property(
        tutorSubjectArb,
        tutorSettingsArb,
        fc.boolean(),
        (row, fields, isAp) => {
          const once = normalizeTutorSubject(row, fields, isAp);
          const twice = normalizeTutorSubject(once, fields, isAp);
          expect(twice).toEqual(once);
          if (!isAp) {
            expect(once.hasApScore).toBeUndefined();
            expect(once.apScore).toBeUndefined();
          }
          if (!once.taken) expect(once.grade).toBeUndefined();
          if (!once.hasApScore) expect(once.apScore).toBeUndefined();
          if (!once.selfStudied) expect(once.selfStudyNote).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Distinct required subject count & availability sufficiency invariant (#1499).
    fc.assert(
      fc.property(
        fc.constantFrom("tutee" as const, "tutor" as const),
        fieldStateArb,
        fieldStateArb,
        fc.array(safeIdArb(1, 6), { maxLength: 6 }),
        (kind, secondState, thirdState, rawIds) => {
          const fields = signupSettings({
            [kind]:
              kind === "tutee"
                ? { secondSubject: secondState }
                : { secondSubject: secondState, thirdSubject: thirdState },
          })[kind];
          const expectedRequired =
            1 +
            (secondState === "required" ? 1 : 0) +
            (kind === "tutor" && thirdState === "required" ? 1 : 0);
          expect(requiredSignupSubjectCount(kind, fields)).toBe(
            expectedRequired,
          );
          const subjects = rawIds.map((id) => ({ id }));
          const distinctCount = new Set(rawIds).size;
          expect(hasEnoughDistinctSubjects(subjects, kind, fields)).toBe(
            distinctCount >= expectedRequired,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Selected-ID reconciliation invariant (#1507): validIds is an order-preserving
    // deduplicated subset of availableIds, removedIds is disjoint, and reconciliation is idempotent.
    fc.assert(
      fc.property(
        fc.array(safeIdArb(1, 6), { maxLength: 8 }),
        fc.array(safeIdArb(1, 6), { maxLength: 8 }),
        (selectedIds, availableIds) => {
          const available = new Set(availableIds);
          const { validIds, removedIds } = reconcileSelectedIds(
            selectedIds,
            availableIds,
          );
          expect(new Set(validIds).size).toBe(validIds.length);
          expect(new Set(removedIds).size).toBe(removedIds.length);
          expect(validIds.every((id) => available.has(id))).toBe(true);
          expect(removedIds.every((id) => !available.has(id))).toBe(true);
          expect(new Set([...validIds, ...removedIds])).toEqual(
            new Set(selectedIds),
          );
          // Idempotence: reconciling validIds again removes nothing.
          expect(reconcileSelectedIds(validIds, availableIds)).toEqual({
            validIds,
            removedIds: [],
          });
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Tutor subject change invariant (#1512): switching to a different subject (including "")
    // clears all course-specific evidence; keeping the same subject preserves the row.
    const emptyTutorRow = {
      taken: undefined,
      grade: "",
      hasApScore: undefined,
      apScore: "",
      selfStudied: undefined,
      selfStudyNote: "",
    };
    fc.assert(
      fc.property(
        tutorSubjectArb,
        fc.oneof(safeIdArb(1, 8), fc.constant("")),
        (row, nextSubjectId) => {
          const updated = changeTutorSubjectRow(
            row,
            nextSubjectId,
            emptyTutorRow,
          );
          if (nextSubjectId === row.subjectId) {
            expect(updated).toEqual(row);
          } else {
            expect(updated).toEqual({
              ...emptyTutorRow,
              subjectId: nextSubjectId,
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // surveyInput lowercases emails
    fc.assert(
      fc.property(
        hostLabelArb,
        hostLabelArb,
        (local, domain) => {
          const mixedEmail = `  ${local.toUpperCase()}@${domain.toUpperCase()}.COM  `;
          const parsed = surveyInput.parse({
            englishName: "Alice",
            email: mixedEmail,
            firstChoiceId: "math",
            secondChoiceId: "",
            agreed: true,
            policyRevision: "rev-1",
          });
          expect(parsed.email).toBe(
            `${local.toLowerCase()}@${domain.toLowerCase()}.com`,
          );
          expect(parsed.secondChoiceId).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Multi-subject availability slot count invariant: demanding N >= 2 active
    // subjects requires at least N distinct non-empty availability slots.
    const subjectChoiceArb = fc.array(
      fc.oneof(
        safeIdArb(1, 8),
        fc.constant(""),
        fc.constant("   "),
        fc.constant(null),
        fc.constant(undefined),
      ),
      { maxLength: 6 },
    );
    const slotListArb = fc.array(
      fc.oneof(safeIdArb(1, 8), fc.constant(""), fc.constant("   ")),
      { maxLength: 8 },
    );

    fc.assert(
      fc.property(
        subjectChoiceArb,
        fc.array(safeIdArb(1, 8), { maxLength: 4 }),
        slotListArb,
        fc.boolean(),
        (choices, dropped, slots, availabilityRequired) => {
          const demanded = demandedTuteeSubjectCount(choices, dropped);
          const minSlots = minimumTuteeAvailabilitySlots(choices, dropped);
          expect(minSlots).toBe(Math.max(1, demanded));

          // Permutation and duplicate invariance
          const reversedChoices = [...choices].reverse();
          const duplicatedChoices = [...choices, ...choices];
          expect(demandedTuteeSubjectCount(reversedChoices, dropped)).toBe(demanded);
          expect(demandedTuteeSubjectCount(duplicatedChoices, dropped)).toBe(demanded);

          const reversedSlots = [...slots].reverse();
          const duplicatedSlots = [...slots, ...slots];
          const enough = hasEnoughTuteeAvailabilitySlots(slots, choices, {
            availabilityRequired,
            droppedSubjectIds: dropped,
          });
          expect(
            hasEnoughTuteeAvailabilitySlots(reversedSlots, choices, {
              availabilityRequired,
              droppedSubjectIds: dropped,
            }),
          ).toBe(enough);
          expect(
            hasEnoughTuteeAvailabilitySlots(duplicatedSlots, choices, {
              availabilityRequired,
              droppedSubjectIds: dropped,
            }),
          ).toBe(enough);

          if (!availabilityRequired) {
            expect(enough).toBe(true);
          } else {
            const distinctValidSlots = new Set(
              slots.map((s) => s.trim()).filter(Boolean),
            );
            expect(enough).toBe(distinctValidSlots.size >= minSlots);
            // Monotonicity: adding a slot never breaks eligibility
            expect(
              hasEnoughTuteeAvailabilitySlots([...slots, "extra-slot"], choices, {
                availabilityRequired: true,
                droppedSubjectIds: dropped,
              }),
            ).toBe(distinctValidSlots.size + (distinctValidSlots.has("extra-slot") ? 0 : 1) >= minSlots);
            // Monotonicity: dropping an additional subject never raises required slots
            if (choices.length > 0) {
              const firstValid = choices.find(
                (c): c is string => typeof c === "string" && c.trim().length > 0,
              );
              if (firstValid) {
                expect(
                  minimumTuteeAvailabilitySlots(choices, [...dropped, firstValid]),
                ).toBeLessThanOrEqual(minSlots);
              }
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("student-signup-answers enforces omission clearing, metadata isolation, canonical digest, equivalence, and editedAt semantics (5b1e0b095)", () => {
    const answersArb = fc.record({
      firstName: fc.constantFrom("Alice", "Bob"),
      lastName: fc.constantFrom("Chen", "Lin"),
      preferredName: fc.constantFrom("", null, "Ali"),
      gradeLevel: fc.constantFrom("", null, "G10", "G11"),
      phone: fc.constantFrom("", null, "555-0100"),
      preferredContact: fc.constantFrom("", "email", "wechat"),
      firstChoiceId: fc.constantFrom("math", "physics"),
      secondChoiceId: fc.constantFrom("", null, "chem"),
      slotIds: fc.array(fc.constantFrom("s1", "s2", "s3"), { maxLength: 5 }),
    });

    fc.assert(
      fc.property(
        answersArb,
        answersArb,
        safeIdArb(1, 12),
        boundedDateArb,
        (origAnswers, nextAnswers, policyRev, baseDate) => {
          const payload = {
            ...origAnswers,
            agreed: true,
            policyRevision: policyRev,
            email: "student@example.com",
          };

          // Omitting phone/secondChoiceId in currentPayload clears them, never resurrects payload values;
          // non-answer metadata keys in currentPayload are ignored and payload metadata survives.
          const currentWithoutOptionals = {
            firstName: nextAnswers.firstName,
            lastName: nextAnswers.lastName,
            firstChoiceId: nextAnswers.firstChoiceId,
            slotIds: nextAnswers.slotIds,
            agreed: false,
            policyRevision: "tampered",
            email: "attacker@example.com",
          };
          const projected = currentStudentSignupPayload({
            payload,
            currentPayload: currentWithoutOptionals,
          });
          expect(Object.hasOwn(projected, "phone")).toBe(false);
          expect(Object.hasOwn(projected, "secondChoiceId")).toBe(false);
          expect(projected.agreed).toBe(true);
          expect(projected.policyRevision).toBe(policyRev);
          expect(projected.email).toBe("student@example.com");

          // studentSignupIntentDigest key-order invariance
          expect(studentSignupIntentDigest(payload)).toBe(
            studentSignupIntentDigest(reverseObjectKeys(payload)),
          );

          // studentSignupAnswersEqual: reflexive, symmetric, slotIds permutation/dedupe & blankable fields
          expect(studentSignupAnswersEqual(origAnswers, origAnswers)).toBe(true);
          expect(studentSignupAnswersEqual(origAnswers, nextAnswers)).toBe(
            studentSignupAnswersEqual(nextAnswers, origAnswers),
          );

          const reorderedVariant = {
            ...origAnswers,
            slotIds: [...origAnswers.slotIds].reverse().concat(origAnswers.slotIds),
            preferredName:
              origAnswers.preferredName === "" ||
              origAnswers.preferredName === null
                ? undefined
                : origAnswers.preferredName,
            phone:
              origAnswers.phone === "" || origAnswers.phone === null
                ? ""
                : origAnswers.phone,
            extraMetadata: "ignored",
          };
          expect(studentSignupAnswersEqual(origAnswers, reorderedVariant)).toBe(
            true,
          );

          // nextStudentSignupEditedAt & effectiveStudentSignupEditedAt
          const priorEdit = new Date(baseDate.getTime() - 10_000);
          const nowEdit = baseDate;
          // Reverting to original clears editedAt
          expect(
            nextStudentSignupEditedAt(
              { payload, currentPayload: nextAnswers, editedAt: priorEdit },
              reorderedVariant,
              nowEdit,
            ),
          ).toBeNull();
          // No-op save keeps priorEdit when different from original
          const sameAsCurrent = nextStudentSignupEditedAt(
            { payload, currentPayload: nextAnswers, editedAt: priorEdit },
            nextAnswers,
            nowEdit,
          );
          if (studentSignupAnswersEqual(payload, nextAnswers)) {
            expect(sameAsCurrent).toBeNull();
            expect(
              effectiveStudentSignupEditedAt({
                payload,
                currentPayload: nextAnswers,
                editedAt: priorEdit,
              }),
            ).toBeNull();
          } else {
            expect(sameAsCurrent).toEqual(priorEdit);
            expect(
              effectiveStudentSignupEditedAt({
                payload,
                currentPayload: nextAnswers,
                editedAt: priorEdit,
              }),
            ).toEqual(priorEdit);
          }
          // Legacy pre-revision row (currentPayload == null) preserves editedAt
          expect(
            effectiveStudentSignupEditedAt({
              payload,
              currentPayload: null,
              editedAt: priorEdit,
            }),
          ).toEqual(priorEdit);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // studentSignupIntentDigest rejects non-JSON & non-plain values
    for (const bad of [
      NaN,
      Infinity,
      -Infinity,
      undefined,
      new Date(),
      new Map(),
      new Set(),
      { nested: NaN },
    ]) {
      expect(() => studentSignupIntentDigest(bad)).toThrow(TypeError);
    }
  });

  it("studentSignupIntentExpiresAt clamps to verificationDueAt only for unconfirmed requests", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.option(boundedDateArb, { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        (receivedAt, confirmedAt, verificationDueAt) => {
          const expiresAt = studentSignupIntentExpiresAt(receivedAt, {
            confirmedAt,
            verificationDueAt,
          });
          const fullWindowMs = +receivedAt + STUDENT_SIGNUP_INTENT_TTL_MS;

          if (confirmedAt !== null) {
            // Regression guard: confirmed requests retain historical verificationDueAt
            // and must always get a fresh 24-hour code window rather than clamping to
            // a past or shorter assignment verification deadline.
            expect(+expiresAt).toBe(fullWindowMs);
          } else if (verificationDueAt === null) {
            expect(+expiresAt).toBe(fullWindowMs);
          } else {
            expect(+expiresAt).toBe(Math.min(fullWindowMs, +verificationDueAt));
            expect(+expiresAt).toBeLessThanOrEqual(+verificationDueAt);
          }
          expect(+expiresAt).toBeLessThanOrEqual(fullWindowMs);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("live unconfirmed survey blockers require active term, OPEN state, null confirmedAt, and non-elapsed verificationDueAt, and never project a stale past dueAt (#1010)", () => {
    const surveyStateArb = fc.constantFrom(
      "OPEN",
      "RECALLED",
      "DISQUALIFIED",
      "ABORTED",
      "INVALID_REJECTED",
    );
    const termIdArb = fc.constantFrom("term-a", "term-b", "term-ended");
    fc.assert(
      fc.property(
        termIdArb,
        fc.option(termIdArb, { nil: null }),
        surveyStateArb,
        fc.option(boundedDateArb, { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        boundedDateArb,
        boundedDateArb,
        (
          intakeTermId,
          activeTermId,
          state,
          confirmedAt,
          verificationDueAt,
          expiresAt,
          now,
        ) => {
          const survey = {
            intakeTermId,
            state,
            confirmedAt,
            verificationDueAt,
            expiresAt,
          };
          const overdue = isOverdueUnconfirmedSurvey(survey, now);
          expect(overdue).toBe(
            confirmedAt === null &&
              verificationDueAt !== null &&
              +verificationDueAt <= +now,
          );

          const live = isLiveUnconfirmedSurvey(survey, activeTermId, now);
          const expectedLive =
            activeTermId !== null &&
            intakeTermId === activeTermId &&
            state === "OPEN" &&
            confirmedAt === null &&
            (verificationDueAt === null || +verificationDueAt > +now);
          expect(live).toBe(expectedLive);

          if (activeTermId === null || intakeTermId !== activeTermId) {
            expect(live).toBe(false);
          }
          if (overdue) {
            expect(live).toBe(false);
          }

          if (activeTermId !== null) {
            const where = liveUnconfirmedSurveyWhere(activeTermId, now, {
              email: { in: ["student@example.test"] },
            });
            expect(where).toEqual({
              email: { in: ["student@example.test"] },
              intakeTermId: activeTermId,
              state: "OPEN",
              confirmedAt: null,
              OR: [
                { verificationDueAt: null },
                { verificationDueAt: { gt: now } },
              ],
            });
          }

          const projected = liveUnconfirmedSurveyDueAt(survey, now);
          if (projected !== null) {
            expect(+projected).toBeGreaterThan(+now);
          }
          if (verificationDueAt !== null) {
            expect(projected).toEqual(
              +verificationDueAt > +now ? verificationDueAt : null,
            );
          } else {
            expect(projected).toEqual(+expiresAt > +now ? expiresAt : null);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("signupRequestGroup precedence, bySignupPriority idempotence/stability, and isCurrentManualSignup hold", () => {
    const subjArb = fc.array(fc.constantFrom("math", "chem", "bio"), {
      maxLength: 3,
    });
    fc.assert(
      fc.property(
        fc.constantFrom("OPEN", "CLOSED", "RECALLED", "EXPIRED"),
        subjArb,
        subjArb,
        fc.boolean(),
        fc.boolean(),
        (state, subjects, assigned, invalid, needsReview) => {
          const group = signupRequestGroup(state, subjects, assigned, {
            invalid,
            needsReview,
          });
          if (needsReview) {
            expect(group).toBe("reviews");
          } else if (state !== "OPEN" || invalid) {
            expect(group).toBe("processed");
          } else if (
            subjects.length > 0 &&
            subjects.every((s) => assigned.includes(s))
          ) {
            expect(group).toBe("assigned");
          } else {
            expect(group).toBe("matching");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // bySignupPriority: idempotent, non-mutating, sorted, stable on equal keys
    const rowArb = fc.record({
      id: fc.constantFrom("a", "b", "c", "d"),
      submittedAt: fc.constantFrom(
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-01-02T00:00:00.000Z"),
        new Date("2026-01-03T00:00:00.000Z"),
      ),
      seq: fc.integer({ min: 0, max: 100 }),
    });
    fc.assert(
      fc.property(fc.array(rowArb, { maxLength: 15 }), (rows) => {
        const snapshot = rows.map((r) => ({ ...r }));
        const sorted1 = bySignupPriority(rows);
        const sorted2 = bySignupPriority(sorted1);
        expect(rows).toEqual(snapshot);
        expect(sorted2).toEqual(sorted1);
        for (let i = 1; i < sorted1.length; i++) {
          const prev = sorted1[i - 1]!;
          const cur = sorted1[i]!;
          const dt =
            prev.submittedAt.getTime() - cur.submittedAt.getTime();
          expect(dt <= 0).toBe(true);
          if (dt === 0) {
            expect(prev.id.localeCompare(cur.id) <= 0).toBe(true);
          }
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // isCurrentManualSignup term & status gating
    fc.assert(
      fc.property(
        fc.constantFrom("PENDING", "ACTIVE", "ARCHIVED", "WITHDRAWN"),
        fc.option(fc.constantFrom("t1", "t2"), { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        fc.boolean(),
        fc.boolean(),
        (status, intakeTermId, submittedAt, hasPairing, retained) => {
          expect(
            isCurrentManualSignup(
              { status, intakeTermId, signupSubmittedAt: submittedAt },
              undefined,
              hasPairing,
              retained,
            ),
          ).toBe(false);

          const res = isCurrentManualSignup(
            { status, intakeTermId, signupSubmittedAt: submittedAt },
            "t1",
            hasPairing,
            retained,
          );
          if (intakeTermId !== null && intakeTermId !== "t1") {
            expect(res).toBe(false);
          } else if (status === "PENDING") {
            expect(res).toBe(true);
          } else if (status !== "ACTIVE") {
            expect(res).toBe(false);
          } else {
            expect(res).toBe(
              retained ||
                (Boolean(submittedAt) && intakeTermId === "t1") ||
                (hasPairing && Boolean(submittedAt)),
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    expect(
      bySignupPriority([
        {
          id: "b",
          submittedAt: new Date("2026-01-01T00:00:00.000Z"),
          priorityAt: new Date("2026-01-10T00:00:00.000Z"),
        },
        {
          id: "a",
          submittedAt: new Date("2026-01-05T00:00:00.000Z"),
          priorityAt: null,
        },
      ]).map((r) => r.id),
    ).toEqual(["a", "b"]);
  });

  it("single-subject drop invariants: never drops last remaining subject, enforces cooldown monotonicity, treats dropped subjects as covered, and demotes priority on reopen", () => {
    const choicePool = fc.constantFrom("math", "econ", "phys", "chem");
    fc.assert(
      fc.property(
        fc.array(choicePool, { minLength: 0, maxLength: 4 }),
        choicePool,
        fc.array(choicePool, { maxLength: 4 }),
        (choices, target, dropped) => {
          const allowed = canRequestSubjectDrop(choices, target, dropped);
          const distinct = [...new Set(choices)];
          const droppedSet = new Set(dropped);
          if (allowed) {
            expect(distinct.includes(target)).toBe(true);
            expect(droppedSet.has(target)).toBe(false);
            expect(
              remainingActiveSubjectCount(distinct, [...droppedSet, target]),
            ).toBeGreaterThanOrEqual(1);
          } else {
            const wouldRemain = remainingActiveSubjectCount(distinct, [
              ...droppedSet,
              target,
            ]);
            expect(
              !distinct.includes(target) ||
                droppedSet.has(target) ||
                wouldRemain < 1,
            ).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.constantFrom("SUBJECT_DROP", "STUDENT_ABORT", "SCHEDULE_CONFLICT"),
        fc.constantFrom("PENDING", "APPROVED", "DENIED", "RECALLED"),
        fc.option(choicePool, { nil: null }),
        fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }),
        fc.integer({ min: -10 * 86_400_000, max: 20 * 86_400_000 }),
        fc.boolean(),
        (kind, state, subjectId, approvedMs, deltaMs, reopened) => {
          const approvedAt = new Date(approvedMs);
          const reopenEligibleAt = computeSubjectDropReopenEligibleAt(approvedAt);
          expect(reopenEligibleAt.getTime() - approvedAt.getTime()).toBe(
            SUBJECT_DROP_COOLDOWN_MS,
          );
          const review = {
            kind,
            state,
            subjectId,
            reopenEligibleAt,
            reopenedAt: reopened
              ? new Date(reopenEligibleAt.getTime() + 1000)
              : null,
          };
          const active = isActiveSubjectDrop(review);
          expect(active).toBe(
            kind === "SUBJECT_DROP" &&
              state === "APPROVED" &&
              Boolean(subjectId) &&
              !reopened,
          );
          expect(activeDroppedSubjectIds([review])).toEqual(
            active && subjectId ? [subjectId] : [],
          );
          const now = new Date(reopenEligibleAt.getTime() + deltaMs);
          expect(canReopenSubjectDrop(review, now)).toBe(
            active && deltaMs >= 0,
          );
          expect(isSubjectDropLockedByCooldown(review, now)).toBe(
            active && deltaMs < 0,
          );
          expect(cooldownLockedDroppedSubjectIds([review], now)).toEqual(
            active && deltaMs < 0 && subjectId ? [subjectId] : [],
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const subjArb = fc.array(fc.constantFrom("math", "econ", "bio"), {
      maxLength: 3,
    });
    fc.assert(
      fc.property(
        fc.constantFrom("OPEN", "RECALLED", "ABORTED"),
        subjArb,
        subjArb,
        subjArb,
        fc.boolean(),
        fc.boolean(),
        (state, subjects, assigned, dropped, invalid, needsReview) => {
          const group = signupRequestGroup(state, subjects, assigned, {
            invalid,
            needsReview,
            droppedSubjects: dropped,
          });
          const activeSubjects = subjects.filter((s) => !dropped.includes(s));
          if (needsReview) expect(group).toBe("reviews");
          else if (state !== "OPEN" || invalid) expect(group).toBe("processed");
          else if (
            activeSubjects.length > 0 &&
            activeSubjects.every((s) => assigned.includes(s))
          )
            expect(group).toBe("assigned");
          else expect(group).toBe("matching");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // #1219: Recall bypass guard — any active assignment, prior firstAssignedAt,
    // active dropped subject, or approved SUBJECT_DROP review mandates whole-period withdrawal.
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 3 }),
        fc.option(boundedDateArb, { nil: null }),
        fc.integer({ min: 0, max: 2 }),
        fc.array(
          fc.record({
            kind: fc.constantFrom("SUBJECT_DROP", "STUDENT_ABORT", "SCHEDULE_CONFLICT"),
            state: fc.constantFrom("PENDING", "APPROVED", "DENIED"),
          }),
          { maxLength: 4 },
        ),
        (pairingCount, firstAssignedAt, droppedCount, reviews) => {
          const pairings = Array.from({ length: pairingCount }, (_, i) => ({ id: `p${i}` }));
          const droppedSubjects = Array.from({ length: droppedCount }, (_, i) => ({ id: `d${i}` }));
          const expected =
            pairingCount > 0 ||
            firstAssignedAt !== null ||
            droppedCount > 0 ||
            reviews.some(
              (r) => r.kind === "SUBJECT_DROP" && r.state === "APPROVED",
            );
          expect(
            requiresQuarterWithdrawal({
              pairings,
              firstAssignedAt,
              droppedSubjects,
              reviews,
            }),
          ).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("requestEmailStatus checks exact case-insensitive ownership and matchesRequestQueueFilter forms an exact 3-way partition", () => {
    fc.assert(
      fc.property(
        hostLabelArb,
        hostLabelArb,
        fc.option(boundedDateArb, { nil: null }),
        (local, otherLocal, verifiedAt) => {
          const email = ` ${local.toUpperCase()}@school.edu `;
          const lower = `${local.toLowerCase()}@school.edu`;

          expect(requestEmailStatus("", { email: lower, emailVerifiedAt: verifiedAt })).toBeNull();
          expect(requestEmailStatus(null, { email: lower, emailVerifiedAt: verifiedAt })).toBeNull();

          expect(
            requestEmailStatus(email, {
              email: lower,
              emailVerifiedAt: verifiedAt,
            }),
          ).toBe(verifiedAt ? "verified" : "unverified");

          // Missing emailVerifiedAt field -> unknown (not unverified)
          expect(requestEmailStatus(email, { email: lower })).toBe("unknown");
          expect(requestEmailStatus(email, null)).toBe("unknown");

          if (otherLocal.toLowerCase() !== local.toLowerCase()) {
            expect(
              requestEmailStatus(email, {
                email: `${otherLocal.toLowerCase()}@school.edu`,
                emailVerifiedAt: verifiedAt,
              }),
            ).toBe("unknown");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const partitionFilters: readonly RequestQueueFilterValue[] = [
      "open",
      "unverified",
      "invalid",
    ];
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (invalid, unverified) => {
        const matched = partitionFilters.filter((filter) =>
          matchesRequestQueueFilter({ invalid, unverified }, filter),
        );
        expect(matched).toHaveLength(1);
        expect(
          matchesRequestQueueFilter({ invalid, unverified }, "all"),
        ).toBe(true);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ===========================================================================
// Cluster 6: Portal access, membership, readiness, profile completion & CAPTCHA
// ===========================================================================

describe("Cluster 6: Portal access, membership, readiness, profile completion & CAPTCHA (eac1d52e1, f09996316, 0c05dc46e, b43a239b4)", () => {
  it("portalAccess enforces suspended/merged/voided lockout, departed non-participation, observer revocation, and non-elevated masking", () => {
    const roleArb = fc.constantFrom(
      "STUDENT",
      "VIEWER",
      "CREW",
      "TUTOR",
      "COORDINATOR",
      "ADMIN",
      "HEAD",
    );
    const departureArb = fc.option(
      fc.record({
        reason: fc.option(fc.constantFrom("GRADUATED", "TRANSFERRED"), {
          nil: null,
        }),
        observerRevoked: fc.boolean(),
        tutorDerived: fc.boolean(),
      }),
      { nil: null },
    );

    fc.assert(
      fc.property(
        roleArb,
        fc.option(boundedDateArb, { nil: null }),
        fc.option(safeIdArb(1, 10), { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        fc.boolean(),
        departureArb,
        (
          role,
          suspendedAt,
          mergedIntoId,
          recoveryVoidedAt,
          tutorAccessRevoked,
          schoolDeparture,
        ) => {
          const access = portalAccess({
            role,
            suspendedAt,
            mergedIntoId,
            recoveryVoidedAt,
            tutorAccessRevoked,
            schoolDeparture,
          });
          const elevated = ["HEAD", "ADMIN", "COORDINATOR"].includes(role);
          const lockedOut = Boolean(
            suspendedAt ?? mergedIntoId ?? recoveryVoidedAt,
          );
          const departed = Boolean(schoolDeparture?.reason);

          expect(access.departed).toBe(departed);
          expect(access.managementReadOnly).toBe(!elevated);
          expect(access.maskManagementData).toBe(!elevated);

          if (lockedOut) {
            expect(access.canReadManagement).toBe(false);
            expect(access.canParticipate).toBe(false);
          }
          if (departed || role === "VIEWER") {
            expect(access.canParticipate).toBe(false);
          }
          if (!lockedOut && !elevated && role !== "VIEWER" && departed) {
            const revoked =
              schoolDeparture!.observerRevoked ||
              (schoolDeparture!.tutorDerived && tutorAccessRevoked);
            expect(access.canReadManagement).toBe(!revoked);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("membershipSchema enforces viewer exclusivity, accountMembership excludes revoked/archived tutors, and hasReadyCredentials checks all 3 gates", () => {
    const rankArb = fc.constantFrom(
      "NONE" as const,
      "COORDINATOR" as const,
      "ADMIN" as const,
      "HEAD" as const,
    );

    fc.assert(
      fc.property(
        rankArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (rank, viewer, tutor, tutee, translator, crew) => {
          const parsed = membershipSchema.safeParse({
            rank,
            viewer,
            tutor,
            tutee,
            translator,
            crew,
          });
          const hasOther =
            rank !== "NONE" || tutor || tutee || translator || crew;
          expect(parsed.success).toBe(!(viewer && hasOther));
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.option(safeIdArb(1, 10), { nil: null }),
        fc.constantFrom("ACTIVE", "ARCHIVED", "OPTED_OUT", null),
        fc.boolean(),
        (tutorId, tutorStatus, tutorAccessRevoked) => {
          const m = accountMembership({
            role: "TUTOR",
            tutorId,
            tutorStatus,
            tutorAccessRevoked,
          });
          expect(m.tutor).toBe(
            Boolean(tutorId) &&
              !tutorAccessRevoked &&
              tutorStatus !== "ARCHIVED",
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.option(fc.constant("scrypt$a$b"), { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        fc.boolean(),
        (passwordHash, emailVerifiedAt, mustChangePassword) => {
          expect(
            hasReadyCredentials({
              passwordHash,
              emailVerifiedAt,
              mustChangePassword,
            }),
          ).toBe(
            Boolean(passwordHash) &&
              Boolean(emailVerifiedAt) &&
              !mustChangePassword,
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("computeMissingProfileFields & isProfileCompletionDraftReady enforce viewer, tutor, workload version 0, and legacy name rules", () => {
    const roleArb = fc.constantFrom(
      "STUDENT",
      "VIEWER",
      "CREW",
      "TUTOR",
      "COORDINATOR",
      "ADMIN",
      "HEAD",
    );

    fc.assert(
      fc.property(
        roleArb,
        fc.option(safeIdArb(1, 12), { nil: null }),
        nameFieldStatesArb,
        fc.boolean(),
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 5 }),
        fc.option(fc.integer({ min: 0, max: 4 }), { nil: null }),
        fc.integer({ min: 0, max: 3 }),
        (
          role,
          username,
          policy,
          isActiveTutor,
          activeSlots,
          selectedSlots,
          preferredBlocks,
          workloadVersion,
        ) => {
          const input: ProfileCompletionEvaluationInput = {
            role,
            username,
            names: {
              firstName: "",
              lastName: "",
              preferredName: "",
              alternativeNames: "",
            },
            legacyName: null,
            nameFieldPolicy: policy,
            academic: academicSummary(null, "26-27"),
            currentSchoolYear: "26-27",
            isActiveTutor,
            activeTimeSlotCount: activeSlots,
            selectedActiveSlotCount: selectedSlots,
            preferredAssignedBlocks: preferredBlocks,
            workloadPreferenceVersion: workloadVersion,
          };
          const missing = computeMissingProfileFields(input);

          if (role === "VIEWER") {
            expect(missing.includes("username")).toBe(false);
            expect(missing.includes("academics")).toBe(false);
          }
          if (!isActiveTutor) {
            expect(missing.includes("availability")).toBe(false);
            expect(missing.includes("preferredSessions")).toBe(false);
          } else if (workloadVersion === 0 || preferredBlocks === null) {
            expect(missing.includes("preferredSessions")).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Legacy name exempts required firstName when all structured Latin parts are blank
    const legacyMissing = computeMissingProfileFields({
      role: "TUTOR",
      username: "alice26",
      names: {
        firstName: "",
        lastName: "",
        preferredName: "",
        alternativeNames: "",
      },
      legacyName: "Alice Legacy",
      nameFieldPolicy: {
        firstName: "required",
        lastName: "optional",
        preferredName: "optional",
        alternativeNames: "optional",
      },
      academic: academicSummary(
        {
          status: "GRADUATED",
          gradeLevel: null,
          rawGrade: null,
          schoolYear: "26-27",
          confirmedAt: new Date(),
          reconfirmRequired: false,
        },
        "26-27",
      ),
      currentSchoolYear: "26-27",
      isActiveTutor: false,
      activeTimeSlotCount: 0,
      selectedActiveSlotCount: 0,
      preferredAssignedBlocks: null,
    });
    expect(legacyMissing).toEqual([]);

    // isProfileCompletionDraftReady: false on empty missing, true when all missing fields valid
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 0, max: 4 }),
        (grade, sessions) => {
          const draft: ProfileCompletionDraft = {
            username: "alice26",
            names: {
              firstName: "Alice",
              lastName: "Chen",
              preferredName: "",
              alternativeNames: "",
            },
            academicStatus: "REPORTED",
            gradeLevel: grade,
            slotIds: ["slot-1"],
            preferredSessions: sessions,
          };
          const baseCtx = {
            nameFieldPolicy: {
              firstName: "required" as const,
              lastName: "optional" as const,
              preferredName: "optional" as const,
              alternativeNames: "optional" as const,
            },
            originalNames: {
              firstName: "",
              lastName: "",
              preferredName: "",
              alternativeNames: "",
            },
            currentSchoolYear: "26-27",
            offeredGrades: ALL_GRADES,
          };
          expect(
            isProfileCompletionDraftReady(draft, { ...baseCtx, missing: [] }),
          ).toBe(false);
          expect(
            isProfileCompletionDraftReady(draft, {
              ...baseCtx,
              missing: [
                "username",
                "name",
                "academics",
                "availability",
                "preferredSessions",
              ],
            }),
          ).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Issue #1165: isProfileCompletionFieldReady("name", ...) maintains exact
    // preservedLegacy parity with computeMissingProfileFields for unsplit accounts,
    // and refuses falling back to preservedLegacy when clearing an already-structured name.
    const optionalLatinPartArb = fc.constantFrom("", "   ", "Alice", "O'Connor");
    const optionalAltNameArb = fc.constantFrom("", "   ", "陈爱丽", "Alicia");
    const legacyNameArb = fc.constantFrom(null, "", "   ", "Alice Legacy");
    fc.assert(
      fc.property(
        nameFieldStatesArb,
        legacyNameArb,
        optionalLatinPartArb,
        optionalLatinPartArb,
        optionalLatinPartArb,
        optionalAltNameArb,
        (
          nameFieldPolicy,
          legacyName,
          firstName,
          lastName,
          preferredName,
          alternativeNames,
        ) => {
          const blankOriginal = {
            firstName: "",
            lastName: "",
            preferredName: "",
            alternativeNames: "",
          };
          const draftNames = {
            firstName,
            lastName,
            preferredName,
            alternativeNames,
          };
          const draft: ProfileCompletionDraft = {
            username: "alice26",
            names: draftNames,
            academicStatus: "GRADUATED",
            gradeLevel: null,
            slotIds: [],
            preferredSessions: null,
          };
          const ready = isProfileCompletionFieldReady("name", draft, {
            nameFieldPolicy,
            originalNames: blankOriginal,
            legacyName,
            currentSchoolYear: "26-27",
            offeredGrades: ALL_GRADES,
          });
          const missingAfter = computeMissingProfileFields({
            role: "TUTOR",
            username: "alice26",
            names: draftNames,
            legacyName,
            nameFieldPolicy,
            academic: academicSummary(
              {
                status: "GRADUATED",
                gradeLevel: null,
                rawGrade: null,
                schoolYear: "26-27",
                confirmedAt: new Date(),
                reconfirmRequired: false,
              },
              "26-27",
            ),
            currentSchoolYear: "26-27",
            isActiveTutor: false,
            activeTimeSlotCount: 0,
            selectedActiveSlotCount: 0,
            preferredAssignedBlocks: null,
          });
          expect(ready).toBe(!missingAfter.includes("name"));

          // Clearing a previously structured firstName must never borrow preservedLegacy
          if (
            nameFieldPolicy.firstName === "required" &&
            !firstName.trim() &&
            !lastName.trim() &&
            !preferredName.trim() &&
            Boolean(legacyName?.trim())
          ) {
            expect(
              isProfileCompletionFieldReady("name", draft, {
                nameFieldPolicy,
                originalNames: { ...blankOriginal, firstName: "Alice" },
                legacyName,
                currentSchoolYear: "26-27",
                offeredGrades: ALL_GRADES,
              }),
            ).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("captchaScene routes viewer vs tutee scenes and captchaGrantInput validates 64 lowercase hex", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        safeIdArb(1, 16),
        fc.constantFrom(...captchaAction.options),
        hexStringArb(64),
        (tuteeScene, viewerScene, action, validGrant) => {
          const config: CaptchaPublicConfig = {
            provider: "aliyun-v2",
            region: "cn",
            prefix: "pref",
            scenes: { tutee: tuteeScene, viewer: viewerScene },
          };
          expect(captchaScene(config, action)).toBe(
            action === "viewer.start" ? viewerScene : tuteeScene,
          );
          expect(captchaGrantInput.safeParse(validGrant).success).toBe(true);
          expect(captchaGrantInput.safeParse(undefined).success).toBe(true);
          expect(
            captchaGrantInput.safeParse(validGrant.slice(0, 63)).success,
          ).toBe(false);
          expect(
            captchaGrantInput.safeParse(`${validGrant.slice(0, 63)}A`).success,
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ===========================================================================
// Cluster 7: Edge/proxy security boundaries
// ===========================================================================

describe("Cluster 7: Edge/proxy security boundaries (c385067c0, 6de9e2a9d, 7702b3389, f3f923cca, ef40cc246, c850d42e0, 485561880)", () => {
  it("canonicalizeClientIp is total, maps IPv4-mapped IPv6 to IPv4, groups IPv6 by /64, and rejects zone IDs; trustedClientIp fails closed", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string({ maxLength: 64 }), { nil: undefined }),
        (raw) => {
          const out = canonicalizeClientIp(raw);
          expect(typeof out).toBe("string");
          expect(out.length).toBeGreaterThan(0);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // IPv4-mapped IPv6 equivalence
    fc.assert(
      fc.property(ipv4Arb, (ipv4) => {
        expect(canonicalizeClientIp(ipv4)).toBe(ipv4);
        expect(canonicalizeClientIp(`::ffff:${ipv4}`)).toBe(ipv4);
        expect(canonicalizeClientIp(`0:0:0:0:0:ffff:${ipv4}`)).toBe(ipv4);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // IPv6 /64 prefix grouping & zone-ID rejection
    const hextetArb = fc.integer({ min: 0, max: 0xffff });
    fc.assert(
      fc.property(
        fc.integer({ min: 0x2000, max: 0x3fff }),
        hextetArb,
        hextetArb,
        hextetArb,
        fc.tuple(hextetArb, hextetArb, hextetArb, hextetArb),
        fc.tuple(hextetArb, hextetArb, hextetArb, hextetArb),
        safeSegmentArb,
        (p0, p1, p2, p3, suffixA, suffixB, zone) => {
          const prefix = [p0, p1, p2, p3].map((h) => h.toString(16)).join(":");
          const addrA = `${prefix}:${suffixA.map((h) => h.toString(16)).join(":")}`;
          const addrB = `${prefix}:${suffixB.map((h) => h.toString(16)).join(":")}`;
          expect(canonicalizeClientIp(addrA)).toBe(`${prefix}::/64`);
          expect(canonicalizeClientIp(addrB)).toBe(`${prefix}::/64`);
          expect(canonicalizeClientIp(`fe80::1%${zone}`)).toBe("unknown");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // trustedClientIp fail-closed without SIGNUP_TRUST_PROXY=true & rejects XFF/comma lists
    fc.assert(
      fc.property(ipv4Arb, ipv4Arb, (ipA, ipB) => {
        const spoofed = new Headers({
          "x-signup-client-ip": ipA,
          "x-forwarded-for": ipB,
          "x-real-ip": ipB,
        });
        withEnv({ SIGNUP_TRUST_PROXY: undefined }, () => {
          expect(trustedClientIp(spoofed)).toBe("unknown");
        });
        withEnv({ SIGNUP_TRUST_PROXY: "false" }, () => {
          expect(trustedClientIp(spoofed)).toBe("unknown");
        });
        withEnv({ SIGNUP_TRUST_PROXY: "true" }, () => {
          expect(trustedClientIp(spoofed)).toBe(ipA);
          // XFF / X-Real-IP alone are never trusted
          expect(
            trustedClientIp(
              new Headers({ "x-forwarded-for": ipB, "x-real-ip": ipB }),
            ),
          ).toBe("unknown");
          // Comma-separated x-signup-client-ip rejected
          expect(
            trustedClientIp(
              new Headers({ "x-signup-client-ip": `${ipA}, ${ipB}` }),
            ),
          ).toBe("unknown");
        });
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("rateLimit, peekRateLimit & resolveRateLimitNamespace enforce non-mutating peek, exact budget, non-sliding blocks, and namespace isolation", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1_000, max: 60_000 }),
        (keySuffix, max, windowMs) => {
          resetRateLimitsForTest();
          let now = 1_700_000_000_000;
          const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
          try {
            const key = `signin:ip:${keySuffix}`;
            expect(resolveRateLimitNamespace(key)).toBe("signin-network");

            // Peek does not allocate or mutate
            expect(peekRateLimit(key, { max, windowMs })).toEqual({
              ok: true,
              remaining: max,
              retryAfterMs: 0,
            });
            expect(rateLimitEntryCountForTest("signin-network")).toBe(0);

            // Exactly max calls succeed
            for (let i = 1; i <= max; i++) {
              const res = rateLimit(key, { max, windowMs });
              expect(res.ok).toBe(true);
              expect(res.remaining).toBe(max - i);
              expect(peekRateLimit(key, { max, windowMs }).remaining).toBe(
                max - i,
              );
            }

            // Blocked calls do not slide the window forward
            const blocked1 = rateLimit(key, { max, windowMs });
            expect(blocked1.ok).toBe(false);
            expect(blocked1.remaining).toBe(0);

            const halfStep = Math.floor(windowMs / 2);
            now += halfStep;
            const blocked2 = rateLimit(key, { max, windowMs });
            expect(blocked2.ok).toBe(false);
            expect(blocked2.retryAfterMs).toBeLessThanOrEqual(
              windowMs - halfStep,
            );

            // After original window elapses, next call succeeds despite blocked2 in the middle
            now += windowMs - halfStep + 1;
            expect(rateLimit(key, { max, windowMs }).ok).toBe(true);

            // Namespace isolation: exhausting signin key does not affect authenticated key
            const authKey = `password-confirmation:${keySuffix}`;
            expect(resolveRateLimitNamespace(authKey)).toBe("authenticated");
            expect(peekRateLimit(authKey, { max: 1, windowMs }).ok).toBe(true);
            resetRateLimitsForTest("signin-network");
            expect(rateLimitEntryCountForTest("signin-network")).toBe(0);
          } finally {
            nowSpy.mockRestore();
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    expect(resolveRateLimitNamespace("pwreset:a")).toBe("recovery");
    expect(resolveRateLimitNamespace("reg:a")).toBe("registration");
    expect(resolveRateLimitNamespace("unsubscribe:a")).toBe("public-endpoints");
    expect(resolveRateLimitNamespace("session-calendar:a")).toBe(
      "session-calendar",
    );
    expect(resolveRateLimitNamespace("other:a")).toBe("default");
  });

  it("readBoundedRequestBody reassembles chunks <= maxBytes, enforces ceiling with spoofed Content-Length, and survives cancel throw", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.uint8Array({ minLength: 0, maxLength: 32 }), {
          minLength: 1,
          maxLength: 8,
        }),
        fc.integer({ min: 0, max: 16 }),
        async (chunks, extraCap) => {
          const combined = Buffer.concat(chunks);
          const maxBytes = combined.byteLength + extraCap;

          const okStream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(chunk);
              }
              controller.close();
            },
          });
          const okResult = await readBoundedRequestBody(
            streamRequest(okStream),
            { maxBytes },
          );
          expect(okResult.status).toBe("ok");
          if (okResult.status === "ok") {
            expect(Buffer.compare(okResult.body, combined)).toBe(0);
          }

          // Strict ceiling with spoofed Content-Length: "1" AND rejecting cancel()
          if (combined.byteLength > 0) {
            const strictMax = combined.byteLength - 1;
            const overStream = new ReadableStream<Uint8Array>({
              start(controller) {
                for (const chunk of chunks) {
                  controller.enqueue(chunk);
                }
                controller.close();
              },
              cancel() {
                return Promise.reject(new Error("cancel failed"));
              },
            });
            const overResult = await readBoundedRequestBody(
              streamRequest(overStream, { "Content-Length": "1" }),
              { maxBytes: strictMax },
            );
            expect(overResult).toEqual({ status: "too_large" });
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("isHealthProbeRequest matches only bodyless GET /api/trpc/health", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("GET", "POST", "PUT", "DELETE", "HEAD", "PATCH"),
        fc.constantFrom(
          "/api/trpc/health",
          "/api/trpc/%68ealth",
          "/api/trpc/health,account.me",
          "/api/trpc/other",
          "/health",
        ),
        fc.option(fc.constantFrom("0", "1", "42"), { nil: undefined }),
        fc.boolean(),
        (method, pathname, contentLength, withTransferEncoding) => {
          const headers = new Headers();
          if (contentLength !== undefined) {
            headers.set("content-length", contentLength);
          }
          if (withTransferEncoding) {
            headers.set("transfer-encoding", "chunked");
          }
          const req = new Request(`https://app.example${pathname}`, {
            method,
            headers,
          });
          const isHealthPath =
            pathname === "/api/trpc/health" ||
            pathname === "/api/trpc/%68ealth";
          const expected =
            method === "GET" &&
            isHealthPath &&
            !withTransferEncoding &&
            (contentLength === undefined || contentLength === "0");
          expect(isHealthProbeRequest(req)).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("trackInFlightRequest release is idempotent and nested withInFlightRequest deduplicates and cleans up on throw", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 1, max: 5 }),
        fc.boolean(),
        async (count, depth, shouldThrow) => {
          resetShutdownStateForTest();
          const releasers = Array.from({ length: count }, () =>
            trackInFlightRequest(),
          );
          expect(getInFlightRequestCount()).toBe(count);

          // Releasing each handle multiple times decrements at most once
          for (let i = 0; i < releasers.length; i++) {
            const release = releasers[i]!;
            release();
            release();
            release();
            expect(getInFlightRequestCount()).toBe(count - i - 1);
          }
          expect(await waitForInFlightRequests(10)).toEqual({
            drained: true,
            remaining: 0,
          });

          // Nested withInFlightRequest deduplicates to count === 1 and cleans up on throw
          const runNested = async (remaining: number): Promise<void> => {
            await withInFlightRequest(async () => {
              expect(getInFlightRequestCount()).toBe(1);
              if (remaining > 1) {
                await runNested(remaining - 1);
              } else if (shouldThrow) {
                throw new Error("boom");
              }
            });
          };
          if (shouldThrow) {
            await expect(runNested(depth)).rejects.toThrow("boom");
          } else {
            await runNested(depth);
          }
          expect(getInFlightRequestCount()).toBe(0);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("signupBurst blocked per-network calls never burn global budget", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      fc.assert(
        fc.property(
          fc.constantFrom<SignupLane>("mail", "complete", "read"),
          fc.integer({ min: 1, max: 30 }),
          (lane, extraBlockedCalls) => {
            resetSignupBurstsForTest();
            const fixedNow = 1_700_000_000_000;

            // Exhaust network A's 240 per-network allowance
            for (let i = 0; i < 240; i++) {
              signupBurst(lane, "203.0.113.1", fixedNow);
            }

            // Extra blocked calls from network A must reject with SignupRetry and NOT touch global budget
            for (let i = 0; i < extraBlockedCalls; i++) {
              let caught: unknown;
              try {
                signupBurst(lane, "203.0.113.1", fixedNow);
              } catch (e) {
                caught = e;
              }
              expect(caught).toBeInstanceOf(TRPCError);
              expect((caught as TRPCError).cause).toBeInstanceOf(SignupRetry);
            }

            // Remaining global budget is still 600 - 240 = 360 (240 for B + 120 for C)
            for (let i = 0; i < 240; i++) {
              signupBurst(lane, "203.0.113.2", fixedNow);
            }
            for (let i = 0; i < 120; i++) {
              signupBurst(lane, "203.0.113.3", fixedNow);
            }
            // 601st total call hits global ceiling
            expect(() => signupBurst(lane, "203.0.113.3", fixedNow)).toThrow(
              TRPCError,
            );
          },
        ),
        { numRuns: 6 },
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("signupIngress rejects oversize query, oversize batch, and oversize public body before invoking handler", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: 1, max: 10 }),
        async (extraQueryLen, extraBatchItems) => {
          resetSignupBurstsForTest();
          resetShutdownStateForTest();
          const handle = vi.fn(async () => new Response("ok"));

          // Oversize query > 32_768
          const bigQueryReq = new Request(
            `https://app.example/api/trpc/tutee.policy?x=${"a".repeat(32_768 + extraQueryLen)}`,
          );
          const qRes = await signupIngress(bigQueryReq, handle);
          expect(qRes.status).toBe(413);
          expect(handle).not.toHaveBeenCalled();

          // Oversize batch > TRPC_BATCH_OPTIONS.maxItems
          const batchPaths = Array.from(
            { length: TRPC_BATCH_OPTIONS.maxItems + extraBatchItems },
            () => "tutee.policy",
          ).join(",");
          const batchReq = new Request(
            `https://app.example/api/trpc/${batchPaths}?batch=1`,
          );
          const bRes = await signupIngress(batchReq, handle);
          expect(bRes.status).toBe(413);
          expect(handle).not.toHaveBeenCalled();

          // Oversize public body > 32_768
          const bodyReq = new Request(
            "https://app.example/api/trpc/tutee.policy",
            {
              method: "POST",
              body: "x".repeat(32_769),
            },
          );
          const bodyRes = await signupIngress(bodyReq, handle);
          expect(bodyRes.status).toBe(413);
          expect(handle).not.toHaveBeenCalled();
        },
      ),
      { numRuns: 15 },
    );
  });

  it("authConfig.callbacks.authorized enforces strict public allowlist", () => {
    const publicExact = [
      "/",
      "/about",
      "/privacy",
      "/help",
      "/signin",
      "/signup",
      "/signup/account",
      "/tutor-signup",
      "/crew-signup",
      "/crew",
      "/viewer-signup",
      "/forgot-password",
      "/reset-password",
      "/unsubscribe",
      "/request-appeal",
      "/register",
      "/register-account",
      "/tutee",
      "/tutee/account",
      "/tutee-signup",
      "/tutee-signup/account",
      "/tutee-signup/appeal",
      "/tutor",
      "/viewer",
      "/history/claim",
    ];
    const authedSession: Session = {
      user: { id: "user-1", email: "user@example.com" },
      role: "STUDENT",
      tutorId: null,
      expires: new Date(Date.now() + 3_600_000).toISOString(),
    };

    fc.assert(
      fc.property(
        fc.constantFrom(...publicExact),
        safeSegmentArb,
        (pubPath, slug) => {
          expect(
            authConfig.callbacks.authorized({
              auth: null,
              request: new NextRequest(`http://localhost:3000${pubPath}`),
            }),
          ).toBe(true);

          // /p/<slug> and /help/<slug> are public
          expect(
            authConfig.callbacks.authorized({
              auth: null,
              request: new NextRequest(`http://localhost:3000/p/${slug}`),
            }),
          ).toBe(true);
          expect(
            authConfig.callbacks.authorized({
              auth: null,
              request: new NextRequest(`http://localhost:3000/help/${slug}`),
            }),
          ).toBe(true);

          // Protected & prefix-collision paths require auth
          for (const privPath of [
            `/admin/${slug}`,
            `/messages/${slug}`,
            `/student/${slug}`,
            `/signin-${slug}`,
            `/about-${slug}`,
            `/tutee-signup/${slug === "account" || slug === "appeal" ? "other" : slug}`,
            "/p",
          ]) {
            const req = new NextRequest(`http://localhost:3000${privPath}`);
            expect(
              authConfig.callbacks.authorized({ auth: null, request: req }),
            ).toBe(false);
            expect(
              authConfig.callbacks.authorized({
                auth: authedSession,
                request: req,
              }),
            ).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("withoutSessionRefreshCookies strips refresh cookies on prefetch while preserving unrelated and clearing cookies", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "authjs.session-token",
          "__Secure-authjs.session-token",
          "authjs.session-token.0",
          "__Secure-authjs.session-token.1",
        ),
        safeSegmentArb,
        safeSegmentArb,
        (sessionName, otherName, tokenVal) => {
          const unrelatedCookie = `pref_${otherName}=${tokenVal}; Path=/`;
          const refreshCookie = `${sessionName}=${tokenVal}; Path=/; HttpOnly`;
          const clearingCookie = `${sessionName}=; Path=/; Max-Age=0`;

          const res = new Response("ok");
          res.headers.append("set-cookie", unrelatedCookie);
          res.headers.append("set-cookie", refreshCookie);
          res.headers.append("set-cookie", clearingCookie);

          const prefetchReq = new NextRequest("http://localhost:3000/messages", {
            method: "GET",
            headers: {
              "sec-fetch-dest": "document",
              "next-router-prefetch": "1",
            },
          });
          const filtered = withoutSessionRefreshCookies(res, prefetchReq);
          const outCookies = filtered.headers.getSetCookie();
          expect(outCookies).toContain(unrelatedCookie);
          expect(outCookies).toContain(clearingCookie);
          expect(outCookies).not.toContain(refreshCookie);

          // Full document GET without prefetch keeps refresh cookie
          const docRes = new Response("ok");
          docRes.headers.append("set-cookie", refreshCookie);
          const docReq = new NextRequest("http://localhost:3000/messages", {
            method: "GET",
            headers: { "sec-fetch-dest": "document" },
          });
          expect(
            withoutSessionRefreshCookies(docRes, docReq).headers.getSetCookie(),
          ).toContain(refreshCookie);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("recoverInvalidSession strips ?token= from redirect callbackUrl while preserving safe params", async () => {
    const secret = "property-test-session-recovery-secret";
    const cookieName = "authjs.session-token";
    const validJwt = await encode({
      secret,
      salt: cookieName,
      maxAge: 3600,
      token: { sub: "user-1", role: "STUDENT", tutorId: null },
    });

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("/messages", "/student", "/admin/requests"),
        safeIdArb(6, 24),
        safeSegmentArb,
        async (protectedPath, secretToken, tabVal) => {
          const req = new NextRequest(
            `http://localhost:3000${protectedPath}?token=${secretToken}&tab=${tabVal}`,
            { headers: { cookie: `${cookieName}=${validJwt}; theme=dark` } },
          );
          const res = await recoverInvalidSession(
            req,
            secret,
            async () => false,
          );
          expect(res).not.toBeNull();
          const locHeader = res?.headers.get("location");
          expect(locHeader).toBeTruthy();
          const loc = new URL(locHeader!);
          expect(loc.pathname).toBe("/signin");
          expect(loc.searchParams.get("reason")).toBe("session-expired");
          const cb = loc.searchParams.get("callbackUrl");
          expect(cb).toBeTruthy();
          const cbUrl = new URL(cb!, "http://localhost:3000");
          expect(cbUrl.pathname).toBe(protectedPath);
          expect(cbUrl.searchParams.has("token")).toBe(false);
          expect(cbUrl.searchParams.get("tab")).toBe(tabVal);
          expect(res?.cookies.get(cookieName)?.maxAge).toBe(0);
          expect(res?.cookies.get("theme")).toBeUndefined();
        },
      ),
      { numRuns: 20 },
    );
  });

  it("isSessionCurrent rejects non-safe-int sessionVersion and merged/voided users", async () => {
    const badVersionArb = fc.oneof(
      fc.constantFrom(
        undefined,
        null,
        NaN,
        Infinity,
        -Infinity,
        "1",
        true,
        1.5,
        Number.MAX_SAFE_INTEGER + 1,
      ),
      fc.double({ noNaN: true, noDefaultInfinity: true }).filter(
        (n) => !Number.isSafeInteger(n),
      ),
    );

    await fc.assert(
      fc.asyncProperty(safeIdArb(1, 12), badVersionArb, async (sub, badVer) => {
        const findUnique = vi.fn();
        const db = { user: { findUnique } } as unknown as Parameters<
          typeof isSessionCurrent
        >[0];
        expect(
          await isSessionCurrent(db, { sub, sessionVersion: badVer }),
        ).toBe(false);
        expect(findUnique).not.toHaveBeenCalled();
      }),
      { numRuns: PROP_RUNS.standard },
    );

    await fc.assert(
      fc.asyncProperty(
        safeIdArb(1, 12),
        fc.integer({ min: 0, max: 100 }),
        fc.boolean(),
        fc.integer({ min: 0, max: 100 }),
        fc.option(safeIdArb(1, 10), { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        async (
          sub,
          tokenVer,
          sameVersion,
          rawDbVer,
          mergedIntoId,
          recoveryVoidedAt,
        ) => {
          const dbVer = sameVersion
            ? tokenVer
            : rawDbVer === tokenVer
              ? rawDbVer + 1
              : rawDbVer;
          const findUnique = vi.fn().mockResolvedValue({
            sessionVersion: dbVer,
            mergedIntoId,
            recoveryVoidedAt,
          });
          const db = { user: { findUnique } } as unknown as Parameters<
            typeof isSessionCurrent
          >[0];
          const expected =
            mergedIntoId === null &&
            recoveryVoidedAt === null &&
            tokenVer === dbVer;
          expect(
            await isSessionCurrent(db, { sub, sessionVersion: tokenVer }),
          ).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("assertIsolatedTestDatabase, utcDatabaseUrl & configureUtcPgTimestamps enforce DB safety and UTC parsing", () => {
    const loopbackArb = fc.constantFrom("localhost", "127.0.0.1", "[::1]");
    const forbiddenParamNames = [
      "host",
      "hostaddr",
      "port",
      "dbname",
      "database",
      "service",
    ] as const;

    // Randomize casing of a forbidden parameter name
    const casedForbiddenKeyArb = fc
      .tuple(
        fc.constantFrom(...forbiddenParamNames),
        fc.array(fc.boolean(), { minLength: 10, maxLength: 10 }),
      )
      .map(([name, flags]) =>
        name
          .split("")
          .map((ch, idx) => (flags[idx] ? ch.toUpperCase() : ch.toLowerCase()))
          .join(""),
      );

    fc.assert(
      fc.property(
        fc.constantFrom("postgres", "postgresql"),
        loopbackArb,
        safeIdArb(1, 16).filter((s) => !s.endsWith("_test")),
        publicHostArb,
        casedForbiddenKeyArb,
        (proto, loopback, dbStem, remoteHost, badQueryKey) => {
          const validUrl = `${proto}://postgres:pass@${loopback}:5432/${dbStem}_test?schema=public`;
          expect(() => assertIsolatedTestDatabase(validUrl)).not.toThrow();

          // Rejects non-loopback host
          expect(() =>
            assertIsolatedTestDatabase(
              `${proto}://postgres:pass@${remoteHost}:5432/${dbStem}_test`,
            ),
          ).toThrow(TEST_DATABASE_GUARD_ERROR);

          // Rejects non-*_test database name
          expect(() =>
            assertIsolatedTestDatabase(
              `${proto}://postgres:pass@${loopback}:5432/${dbStem}`,
            ),
          ).toThrow(TEST_DATABASE_GUARD_ERROR);

          // Rejects ANY case-variant of forbidden override query params
          expect(() =>
            assertIsolatedTestDatabase(
              `${proto}://postgres:pass@${loopback}:5432/${dbStem}_test?${badQueryKey}=evil`,
            ),
          ).toThrow(TEST_DATABASE_GUARD_ERROR);

          // utcDatabaseUrl appends -c timezone=UTC last and preserves existing options
          const withExistingOpt = `${validUrl}&options=${encodeURIComponent("-c timezone=Asia/Shanghai")}`;
          const utcRes = new URL(utcDatabaseUrl(withExistingOpt));
          expect(utcRes.searchParams.get("options")).toBe(
            "-c timezone=Asia/Shanghai -c timezone=UTC",
          );
          expect(utcRes.searchParams.get("schema")).toBe("public");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // configureUtcPgTimestamps parses naive TIMESTAMP strings as UTC without mutating global parsers
    const globalParserBefore: unknown = types.getTypeParser(
      types.builtins.TIMESTAMP,
      "text",
    );
    const client = new Client();
    configureUtcPgTimestamps(client);
    const parse = client.getTypeParser(types.builtins.TIMESTAMP, "text") as (
      value: string,
    ) => Date | number | null;

    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.integer({ min: 0, max: 23 }),
        fc.integer({ min: 0, max: 59 }),
        fc.integer({ min: 0, max: 59 }),
        fc.integer({ min: 0, max: 999 }),
        (dateKey, hh, mm, ss, ms) => {
          const h = String(hh).padStart(2, "0");
          const m = String(mm).padStart(2, "0");
          const s = String(ss).padStart(2, "0");
          const f = String(ms).padStart(3, "0");
          const naive = `${dateKey} ${h}:${m}:${s}.${f}`;
          const expected = new Date(`${dateKey}T${h}:${m}:${s}.${f}Z`);
          expect(parse(naive)).toEqual(expected);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    expect(parse("infinity")).toBe(Infinity);
    expect(parse("-infinity")).toBe(-Infinity);
    expect(types.getTypeParser(types.builtins.TIMESTAMP, "text")).toBe(
      globalParserBefore,
    );
  });

  it("buildEnforcedCsp & proxy nonce forwarding never admit unsafe-inline/unsafe-eval scripts in production and always overwrite spoofed x-nonce", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.string({
          unit: fc.constantFrom(
            ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=-_".split(
              "",
            ),
          ),
          minLength: 1,
          maxLength: 40,
        }),
        (isDev, upgradeInsecureRequests, spoofedNonce) => {
          const nonce = generateCspNonce();
          expect(nonce).toMatch(/^[A-Za-z0-9+/=]{24}$/);
          const csp = buildEnforcedCsp({
            nonce,
            isDev,
            upgradeInsecureRequests,
          });
          const directives = csp.split("; ").map((d) => d.trim());
          const scriptSrc = directives.find((d) => d.startsWith("script-src "));
          expect(scriptSrc).toBeDefined();
          expect(scriptSrc).toContain(`'nonce-${nonce}'`);
          expect(scriptSrc).toContain("'strict-dynamic'");
          expect(scriptSrc).not.toContain("'unsafe-inline'");
          if (!isDev) {
            expect(scriptSrc).not.toContain("'unsafe-eval'");
          } else {
            expect(scriptSrc).toContain("'unsafe-eval'");
          }
          expect(directives).toContain("object-src 'none'");
          expect(directives).toContain("base-uri 'none'");
          expect(directives).toContain("form-action 'self'");
          expect(directives).toContain("frame-ancestors 'none'");
          expect(directives.includes("upgrade-insecure-requests")).toBe(
            upgradeInsecureRequests,
          );

          // Forwarding must overwrite any client-supplied x-nonce value.
          const res = NextResponse.next();
          attachProxyRequestHeaderOverrides(
            res,
            new Headers({ [CSP_NONCE_HEADER]: spoofedNonce }),
            { [CSP_NONCE_HEADER]: nonce, "content-security-policy": csp },
          );
          expect(res.headers.get(`x-middleware-request-${CSP_NONCE_HEADER}`)).toBe(
            nonce,
          );
          if (spoofedNonce !== nonce) {
            expect(
              res.headers.get(`x-middleware-request-${CSP_NONCE_HEADER}`),
            ).not.toBe(spoofedNonce);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("rateLimit namespaces isolate auth-boundary, invitation-auth, live-poll, and i18n keys from authenticated and signin namespaces", () => {
    fc.assert(
      fc.property(
        safeSegmentArb,
        fc.constantFrom("signin-invitation:", "register-action:"),
        fc.constantFrom("live-poll:sse:", "live-poll:fp:", "live-poll:identity:"),
        fc.constantFrom("i18n-bundle:", "locale-action:"),
        (suffix, invitationAuthPrefix, livePollPrefix, i18nPrefix) => {
          expect(resolveRateLimitNamespace(`auth-route:${suffix}`)).toBe(
            "auth-boundary",
          );
          expect(
            resolveRateLimitNamespace(`${invitationAuthPrefix}${suffix}`),
          ).toBe("invitation-auth");
          expect(resolveRateLimitNamespace(`${livePollPrefix}${suffix}`)).toBe(
            "live-poll",
          );
          expect(resolveRateLimitNamespace(`${i18nPrefix}${suffix}`)).toBe(
            "i18n",
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  // Regression invariants for #1176: departed, VIEWER, and stale-policy messaging gates.
  it("canSendDirectMessage fails closed on departed, restricted, suspended, merged, or voided senders", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.option(boundedDateArb, { nil: null }),
        fc.option(safeIdArb(1, 16), { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        fc.boolean(),
        (restricted, suspendedAt, mergedIntoId, recoveryVoidedAt, departed) => {
          const allowed = canSendDirectMessage({
            restricted,
            suspendedAt,
            mergedIntoId,
            recoveryVoidedAt,
            departed,
          });
          const expected =
            !restricted &&
            suspendedAt === null &&
            mergedIntoId === null &&
            recoveryVoidedAt === null &&
            !departed;
          expect(allowed).toBe(expected);
          if (departed) expect(allowed).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("canUseActiveTuteeMessaging never lets departed accounts, VIEWERs, or non-tuteeMember accounts pass and requires current tutee-policy for dual-role accounts", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...MESSAGE_ROLES),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (role, departed, hasTutorLink, tuteeMember, hasCurrentTuteePolicy) => {
          const allowed = canUseActiveTuteeMessaging({
            role,
            departed,
            hasTutorLink,
            tuteeMember,
            hasCurrentTuteePolicy,
          });
          if (departed || role === "VIEWER" || !tuteeMember) {
            expect(allowed).toBe(false);
          } else if (hasTutorLink) {
            expect(allowed).toBe(hasCurrentTuteePolicy);
          } else {
            expect(allowed).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("availableMessageRecipientWhere always excludes self, restricted users, VIEWERs, and departed accounts with defensive copy", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        fc.array(safeIdArb(1, 16), { maxLength: 10 }),
        (senderId, restrictedUserIds) => {
          const snapshot = [...restrictedUserIds];
          const where = availableMessageRecipientWhere(
            senderId,
            restrictedUserIds,
          );
          restrictedUserIds.push("mutated-after-call");
          expect(where).toEqual({
            mergedIntoId: null,
            recoveryVoidedAt: null,
            suspendedAt: null,
            role: { not: "VIEWER" },
            id: { not: senderId, notIn: snapshot },
            NOT: { schoolDeparture: { is: { reason: { not: null } } } },
          });
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("ingressMaxBodyBytes strictly scopes 32 MiB and 2 MiB caps to allowlisted verified-session procedures (#1113)", () => {
    const pathArb = fc.oneof(
      fc.constantFrom(...RECORD_TRANSFER_BODY_PATHS),
      fc.constantFrom(...EXTENDED_AUTH_BODY_PATHS),
      fc.constantFrom(
        "tutee.signupOptions",
        "tutee.submitSurvey",
        "admin.users",
        "account.me",
        "",
      ),
      prototypeKeyArb,
      safeIdArb(1, 10).map((s) => `router.${s}`),
    );

    fc.assert(
      fc.property(
        fc.array(pathArb, { minLength: 0, maxLength: 5 }),
        fc.boolean(),
        (paths, hasVerifiedSession) => {
          const cap = ingressMaxBodyBytes(paths, hasVerifiedSession);
          if (
            !hasVerifiedSession ||
            paths.length === 0 ||
            paths.some((p) => !p || signupLane(p) !== null)
          ) {
            expect(cap).toBe(DEFAULT_TRPC_MAX_BODY_BYTES);
            return;
          }
          if (
            paths.length === 1 &&
            RECORD_TRANSFER_BODY_PATHS.has(paths[0]!)
          ) {
            expect(cap).toBe(RECORD_TRANSFER_MAX_BODY_BYTES);
            return;
          }
          if (paths.every((p) => EXTENDED_AUTH_BODY_PATHS.has(p))) {
            expect(cap).toBe(MEDIUM_TRPC_MAX_BODY_BYTES);
            return;
          }
          expect(cap).toBe(DEFAULT_TRPC_MAX_BODY_BYTES);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("hasVerifiedSessionCookie rejects arbitrary forged cookies, binds namespace salt, and blocks >32 KiB POSTs (#1113)", async () => {
    const b64uChar = fc.constantFrom(
      ..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".split(
        "",
      ),
    );
    const b64uSeg = fc.string({ unit: b64uChar, minLength: 2, maxLength: 16 });
    const fakeJweArb = fc
      .tuple(b64uSeg, b64uSeg, b64uSeg, b64uSeg, b64uSeg)
      .map((parts) => parts.join("."));
    const cookieNameArb = fc.constantFrom(
      "authjs.session-token",
      "__Secure-authjs.session-token",
    );

    await fc.assert(
      fc.asyncProperty(
        cookieNameArb,
        fc.oneof(safeIdArb(1, 32), fakeJweArb),
        fc.constantFrom("recordTransfer.import", "home.setLayout", "admin.users"),
        async (cookieName, forgedVal, targetPath) => {
          const cookie = `${cookieName}=${forgedVal}`;
          expect(await hasVerifiedSessionCookie(cookie)).toBe(false);
          const handle = vi.fn(async () => new Response("ok"));
          const res = await signupIngress(
            new Request(`http://localhost/api/trpc/${targetPath}`, {
              method: "POST",
              headers: { cookie },
              body: "x".repeat(DEFAULT_TRPC_MAX_BODY_BYTES + 1),
            }),
            handle,
          );
          expect(res.status).toBe(413);
          expect(handle).not.toHaveBeenCalled();
        },
      ),
      { numRuns: PROP_RUNS.heavy },
    );

    const secret = process.env.AUTH_SECRET ?? "test-secret";
    await fc.assert(
      fc.asyncProperty(
        safeIdArb(2, 16),
        cookieNameArb,
        fc.boolean(),
        async (sub, cookieName, reverseChunks) => {
          const otherName =
            cookieName === "authjs.session-token"
              ? "__Secure-authjs.session-token"
              : "authjs.session-token";
          const jwt = await encode({
            secret,
            salt: cookieName,
            maxAge: 3600,
            token: { sub, role: "ADMIN", tutorId: null, authTime: Date.now() },
          });
          expect(await hasVerifiedSessionCookie(`${cookieName}=${jwt}`)).toBe(true);
          expect(await hasVerifiedSessionCookie(`${otherName}=${jwt}`)).toBe(false);

          const expiredJwt = await encode({
            secret,
            salt: cookieName,
            maxAge: 3600,
            token: {
              sub,
              role: "ADMIN",
              tutorId: null,
              authTime: Date.now() - 8 * 24 * 60 * 60_000,
            },
          });
          expect(
            await hasVerifiedSessionCookie(`${cookieName}=${expiredJwt}`),
          ).toBe(false);

          const mid = Math.ceil(jwt.length / 2);
          const c0 = `${cookieName}.0=${jwt.slice(0, mid)}`;
          const c1 = `${cookieName}.1=${jwt.slice(mid)}`;
          const chunkHeader = reverseChunks ? `${c1}; ${c0}` : `${c0}; ${c1}`;
          expect(await hasVerifiedSessionCookie(chunkHeader)).toBe(true);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("#1014 clearRateLimitKey removes only the targeted cooldown key in its namespace without disturbing sibling keys", () => {
    fc.assert(
      fc.property(
        safeIdArb(4, 20),
        safeIdArb(4, 20),
        (idA, idB) => {
          fc.pre(idA !== idB);
          resetRateLimitsForTest("registration");
          const keyA = `history-setup-cooldown:${idA}`;
          const keyB = `history-setup-cooldown:${idB}`;
          const opts = { max: 1, windowMs: 60_000, namespace: "registration" as const };

          expect(rateLimit(keyA, opts).ok).toBe(true);
          expect(rateLimit(keyB, opts).ok).toBe(true);
          expect(peekRateLimit(keyA, opts).ok).toBe(false);
          expect(peekRateLimit(keyB, opts).ok).toBe(false);

          clearRateLimitKey(keyA, "registration");
          expect(peekRateLimit(keyA, opts).ok).toBe(true);
          expect(peekRateLimit(keyB, opts).ok).toBe(false);
          expect(rateLimit(keyA, opts).ok).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("#1264 readStudentSignupRestriction with publicCaller fails closed to null on any ineligible or stale-revision account without querying quarter blocks", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.record({
            missing: fc.constant(false),
            verified: fc.constant(true),
            mustChangePassword: fc.constant(false),
            suspended: fc.constant(false),
            merged: fc.constant(false),
            recoveryVoided: fc.constant(false),
            dbRevision: fc.integer({ min: 0, max: 5 }),
            revisionDelta: fc.constant(0),
            role: fc.constantFrom("VIEWER", "STUDENT", "TUTOR", "ADMIN"),
            blocked: fc.boolean(),
          }),
          fc.record({
            missing: fc.boolean(),
            verified: fc.boolean(),
            mustChangePassword: fc.boolean(),
            suspended: fc.boolean(),
            merged: fc.boolean(),
            recoveryVoided: fc.boolean(),
            dbRevision: fc.integer({ min: 0, max: 5 }),
            revisionDelta: fc.integer({ min: -2, max: 2 }),
            role: fc.constantFrom("VIEWER", "STUDENT", "TUTOR", "ADMIN"),
            blocked: fc.boolean(),
          }),
        ),
        async (state) => {
          const sessionRevision = Math.max(
            0,
            state.dbRevision + state.revisionDelta,
          );
          const quarterBlockFindFirst = vi.fn(async () =>
            state.blocked ? { id: "block-1" } : null,
          );
          const account = state.missing
            ? null
            : {
                id: "u-prop",
                email: "prop@example.test",
                role: state.role,
                emailVerifiedAt: state.verified
                  ? new Date("2026-09-01T00:00:00Z")
                  : null,
                mustChangePassword: state.mustChangePassword,
                historyAccessRevision: state.dbRevision,
                suspendedAt: state.suspended
                  ? new Date("2026-09-02T00:00:00Z")
                  : null,
                mergedIntoId: state.merged ? "other-user" : null,
                recoveryVoidedAt: state.recoveryVoided
                  ? new Date("2026-09-03T00:00:00Z")
                  : null,
              };
          const tx = {
            user: { findUnique: vi.fn(async () => account) },
            retiredHistoryOwnership: { findMany: vi.fn(async () => []) },
            historyRowOwnership: { findMany: vi.fn(async () => []) },
            studentQuarterBlock: { findFirst: quarterBlockFindFirst },
          } as unknown as Parameters<typeof readStudentSignupRestriction>[0];

          const result = await readStudentSignupRestriction(
            tx,
            "term-active",
            "u-prop",
            {
              publicCaller: true,
              expectedHistoryRevision: sessionRevision,
            },
          );

          const eligible =
            !state.missing &&
            state.verified &&
            !state.mustChangePassword &&
            !state.suspended &&
            !state.merged &&
            !state.recoveryVoided &&
            state.dbRevision === sessionRevision;

          if (!eligible) {
            expect(result).toBeNull();
            expect(quarterBlockFindFirst).not.toHaveBeenCalled();
          } else {
            expect(result).toEqual({
              blocked: state.blocked,
              canOpenWorkspace: state.role !== "VIEWER",
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1265 resolveSignedInAccountPrefills never queries TutorApplication without a linked tutorId and always scopes linked queries to user.tutorId with invalidatedAt: null", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.option(safeIdArb(3, 16), { nil: null }),
        fc.array(safeIdArb(3, 12).map((s) => `${s}@example.test`), {
          minLength: 1,
          maxLength: 3,
        }),
        async (tutorId, verifiedEmails) => {
          const tutorAppFindFirst = vi.fn(async () => ({
            preferredContact: "Linked Contact",
          }));
          const db = {
            tutee: { findMany: vi.fn(async () => []) },
            tutorApplication: { findFirst: tutorAppFindFirst },
            crewApplication: { findFirst: vi.fn(async () => null) },
            tutorAvailability: { findMany: vi.fn(async () => []) },
          } as unknown as Parameters<typeof resolveSignedInAccountPrefills>[0];
          const user = {
            id: "u-prop-prefill",
            email: verifiedEmails[0]!,
            tutorId,
            tutorAccessRevoked: false,
            studentId: null,
          } as unknown as SignedInSignupUser;

          const prefills = await resolveSignedInAccountPrefills(
            db,
            user,
            verifiedEmails,
            [],
          );

          if (tutorId === null) {
            expect(tutorAppFindFirst).not.toHaveBeenCalled();
            expect(prefills.preferredContact).toBeNull();
          } else {
            expect(tutorAppFindFirst).toHaveBeenCalledWith({
              where: {
                OR: [
                  { requestedTutorId: tutorId },
                  { promotedTutorId: tutorId, status: "ACCEPTED" },
                ],
                invalidatedAt: null,
                preferredContact: { not: null },
              },
              orderBy: { createdAt: "desc" },
              select: { preferredContact: true },
            });
            expect(prefills.preferredContact).toBe("Linked Contact");
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("#1445 resolveSurveyAcademicIntake uses projected currentPayload gradeLevel while preserving source-owned academicSnapshot version and original submittedAt", () => {
    const gradeArb = fc.option(
      fc.constantFrom("9", "10", "11", "12", "Grade 9", "Grade 11", "G10"),
      { nil: undefined },
    );
    const baseFields = {
      englishName: "Student Example",
      email: "student@example.test",
      preferredContact: "student@example.test",
      firstChoiceId: "math",
      slotIds: ["slot-1"],
      signatureName: "Student Example",
      agreed: true,
      policyRevision: "rev-1",
    };

    fc.assert(
      fc.property(
        gradeArb,
        fc.boolean(),
        gradeArb,
        fc.option(safeIdArb(3, 12), { nil: null }),
        fc.option(fc.integer({ min: 0, max: 20 }), { nil: null }),
        safeIdArb(3, 12),
        fc.boolean(),
        fc.option(safeIdArb(3, 12), { nil: null }),
        fc.option(fc.integer({ min: 0, max: 20 }), { nil: null }),
        boundedDateArb,
        (
          originalGrade,
          hasReplacement,
          replacementGrade,
          payloadAccountId,
          payloadProfileVersion,
          otherUserId,
          matchAccountId,
          spoofedAccountId,
          spoofedProfileVersion,
          submittedAt,
        ) => {
          const userId =
            matchAccountId && payloadAccountId !== null
              ? payloadAccountId
              : otherUserId;
          const payload = {
            ...baseFields,
            ...(originalGrade !== undefined ? { gradeLevel: originalGrade } : {}),
            academicAccountId: payloadAccountId,
            academicProfileVersion: payloadProfileVersion,
          };
          const currentPayload = hasReplacement
            ? {
                englishName: "Updated Student",
                preferredContact: "updated@example.test",
                firstChoiceId: "math",
                slotIds: ["slot-1"],
                ...(replacementGrade !== undefined
                  ? { gradeLevel: replacementGrade }
                  : {}),
                // Attempted spoofing in currentPayload must never override row.payload metadata.
                academicAccountId: spoofedAccountId,
                academicProfileVersion: spoofedProfileVersion,
              }
            : null;

          const resolved = resolveSurveyAcademicIntake(
            { payload, currentPayload, submittedAt },
            userId,
          );

          expect(resolved.gradeLevel).toBe(
            hasReplacement ? replacementGrade : originalGrade,
          );
          expect(resolved.submittedAt).toBe(submittedAt);
          expect(resolved.expectedProfileVersion).toBe(
            payloadAccountId === userId
              ? (payloadProfileVersion ?? undefined)
              : undefined,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("keeps Auth.js callbacks.redirect strictly same-origin and blocks double-slash/backslash/control tricks while preserving /signin error flows", () => {
    const baseUrl = "https://school.example.edu";
    const maliciousArb = fc.oneof(
      fc.constantFrom(
        "//evil.example",
        "//evil.example/path",
        "/\\evil.example",
        "/%2fevil.example",
        "/%5cevil.example",
        "https://evil.example/phish",
        "javascript:alert(1)",
        "/dashboard\r\nSet-Cookie: a=b",
        "https://user:pass@school.example.edu/admin",
      ),
      fc
        .stringMatching(/^[a-z0-9.-]{1,16}$/)
        .map((host) => `//${host}.example/p`),
    );

    fc.assert(
      fc.property(maliciousArb, (url) => {
        expect(sanitizeAuthRedirectUrl(url, baseUrl)).toBe(baseUrl);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const safePathArb = fc.constantFrom(
      "/",
      "/dashboard",
      "/admin/users?role=ADMIN",
      "/signin?error=CredentialsSignin",
      "/signin?callbackUrl=%2Fregister%3Finvitation%3Dinv123",
      "/signin?error=CredentialsSignin&callbackUrl=%2Fdashboard",
      `${baseUrl}/signin?error=AccessDenied`,
      `${baseUrl}/student?view=schedule#upcoming`,
    );
    fc.assert(
      fc.property(safePathArb, (url) => {
        const sanitized = sanitizeAuthRedirectUrl(url, baseUrl);
        const parsed = new URL(sanitized);
        expect(parsed.origin).toBe(baseUrl);
        expect(parsed.pathname.startsWith("//")).toBe(false);
        expect(sanitized).toBe(new URL(url, baseUrl).href);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });
});
