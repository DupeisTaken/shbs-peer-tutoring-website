import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z, ZodError } from "zod";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { LOCALES } from "~/i18n/config";
import {
  isEnglishErrorLocale,
  isKnownLocalizedAccountError,
  localizeAccountError,
  localizeAccountErrorOrFallback,
  localizeClientError,
} from "~/lib/account-error-message";
import {
  APPLICATION_COMPLETIONS,
  APPLICATION_IDENTITIES,
  APPLICATION_SORTS,
  emptyApplicationFilters,
  matchesApplicationFilters,
  sortApplications,
  type ApplicationFilters,
  type ApplicationSort,
} from "~/lib/application-filters";
import { captchaAction, captchaGrantInput, captchaScene } from "~/lib/captcha";
import {
  errorRecoveryKey,
  formatClientError,
  type KnownErrorCode,
} from "~/lib/client-error-message";
import { deepMerge, UNSAFE_KEYS } from "~/lib/deep-merge";
import {
  PATROL_CHANGED_MESSAGE,
  PUBLISHED_SESSION_DECLINE_MESSAGE,
  STALE_RECORD_MESSAGE,
  localizedLegacySignupDeclineError,
  localizedPatrolCorrectionError,
  localizedStaleRecordError,
} from "~/lib/domain-error-codes";
import { POLICY_SLUGS, policySlugSchema } from "~/lib/domain-schemas";
import { formatHomeImageUploadError } from "~/lib/home-image-upload-error";
import { isPlainRecord } from "~/lib/is-plain-record";
import {
  legacySignupDeclineSnapshotSchema,
  legacySignupDeclineView,
} from "~/lib/legacy-signup-decline";
import {
  MAX_COLLATOR_CACHE_ENTRIES,
  _collatorCacheSizeForTests,
  compareLocaleStrings,
  getLocaleCollator,
} from "~/lib/locale-collator";
import {
  effectiveNotificationPreference,
  isCategoryPermittedForUser,
  isNotificationCategory,
  notificationCategories,
  notificationCategory,
  notificationLockCategories,
} from "~/lib/notification-categories";
import {
  formatNotificationInApp,
  notificationInAppEvent,
} from "~/lib/notification-details";
import {
  formatNotificationEvent,
  notificationEvent,
  notificationEvents,
  schoolCalendarNotificationEvents,
} from "~/lib/notification-events";
import {
  notificationAttendanceStatus,
  notificationCard,
  notificationLabel,
  notificationList,
  notificationSchedule,
} from "~/lib/notification-facts";
import {
  NEW_PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  newPasswordLengthError,
} from "~/lib/password-contract";
import {
  buildPersonSearchTerms,
  matchesNormalizedSearchTerms,
  matchesPersonSearch,
  normalizeSearchText,
  type SearchablePerson,
} from "~/lib/person-search";
import {
  personalSchedulePage,
  personalScheduleReadInput,
} from "~/lib/personal-schedule";
import {
  isEmailCodeFormat,
  normalizeEmailCode,
  normalizeRegCode,
  normalizeRegCodeDraft,
} from "~/lib/registration-code";
import { isManagementCode, REGISTRATION_KINDS } from "~/lib/registration-kind";
import { requestEmailStatus } from "~/lib/request-email-status";
import { requesterLabels } from "~/lib/requester-labels";
import { reviewInstant, reviewInstantValue } from "~/lib/review-instant";
import {
  auditEntityLabelKey,
  auditEnumLabelKey,
  auditFieldLabelKey,
  auditReferenceEntity,
  isPrivateIdentityField,
  reviewEntity,
  reviewSchema,
} from "~/lib/review-vocabulary";
import { roomReference } from "~/lib/room-reference";
import {
  applyConfiguredContactMethod,
  contactMethodOptionInputSchema,
  createCustomContactMethodId,
  detectConfiguredContactMethod,
  resolveContactMethods,
  stripConfiguredContactMethodPrefix,
  tuteeContactConfig,
  tuteeContactConfigInputSchema,
} from "~/lib/signup-contact-config";
import {
  resolveSignupErrorKey,
  type SignupErrorLike,
} from "~/lib/signup-error-key";
import {
  SIGNUP_FIELDS,
  changeTutorSubjectRow,
  fieldMissing,
  fieldStateSchema,
  hasEnoughDistinctSubjects,
  missingTuteeFields,
  missingTutorSubject,
  normalizeTuteeFields,
  normalizeTutorSubject,
  reconcileSelectedIds,
  requiredSignupSubjectCount,
  signupFormSchema,
  signupSettings,
  type FieldState,
  type TutorSubjectFields,
} from "~/lib/signup-fields";
import {
  bySignupPriority,
  signupRequestGroup,
  signupSourceLabel,
} from "~/lib/signup-request-groups";
import {
  demandedTuteeSubjectCount,
  hasEnoughTuteeAvailabilitySlots,
  minimumTuteeAvailabilitySlots,
  signedInSurveyAnswersInput,
  surveyInput,
  surveyToken,
} from "~/lib/student-signup";
import { sortTutorSubjectRows } from "~/lib/subject-display-order";
import { translationMessageCompatibility } from "~/lib/translation-message-contract";
import {
  isAbortErrorMessage,
  isTransportNetworkMessage,
} from "~/lib/transport-error";
import {
  trpcProcedureKey,
  trpcQueryKey,
  trpcRouterPredicate,
} from "~/lib/trpc-query-key";
import {
  indexUserFilterRow,
  isTutorStatusApplicable,
  matchesIndexedUserFilters,
  matchesSelection,
  matchesUserFilters,
  normalizeUserFilters,
  parseUserFilters,
  type Selection,
  type UserFilterMember,
  type UserFilters,
} from "~/lib/user-filters";
import {
  formatTRPCErrorShape,
  humanizeValidationIssue,
  validationSummary,
} from "~/server/api/error-formatter";
import { auditFilters, auditWhere } from "~/server/audit/filters";
import {
  findDatabaseErrorCode,
  isDeadlockError,
  isLockNotAvailableError,
  isSerializationError,
  isUniqueConstraintError,
  walkErrorChain,
} from "~/server/pg-errors";
import {
  PROP_RUNS,
  PROTOTYPE_KEYS,
  boundedDateArb,
  hexStringArb,
  ianaTimeZoneArb,
  isoDateKeyArb,
  permuteWithKeys,
  prototypeKeyArb,
  safeIdArb,
} from "./helpers";

// ---------------------------------------------------------------------------
// Shared adversarial arbitraries (fast-check v4 APIs only)
// ---------------------------------------------------------------------------

const WHITESPACE_ONLY_ARBS = [
  "",
  " ",
  "   ",
  "\t\n\r",
  "\u00A0\u2000\u2003\u3000",
  " \t\u00A0\n ",
] as const;

const REGEX_META_STRINGS = [
  "[",
  "(",
  ")",
  "*",
  "+",
  "?",
  "\\",
  "^$",
  "(a+)+$",
  "[[[[[",
  "a|b{1,9999}",
  ".*+?^${}()|[]\\",
] as const;

const DOLLAR_INJECTION_TOKENS = [
  "$&",
  "$$",
  "$'",
  "$`",
  "$1",
  "$99",
  "{suffix}",
  "{details}",
  "{missing}",
  "{names}",
] as const;

const NON_EN_LOCALES = LOCALES.filter((l) => l !== "en");

const adversarialPrimitiveArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constant(undefined),
  fc.constant(null),
  fc.boolean(),
  fc.constant(Number.NaN),
  fc.constant(Number.POSITIVE_INFINITY),
  fc.constant(Number.NEGATIVE_INFINITY),
  fc.constant(-0),
  fc.constant(0),
  fc.constant(-1),
  fc.constant(1.5),
  fc.constant(Number.MAX_SAFE_INTEGER + 1),
  fc.constant(Number.MIN_SAFE_INTEGER - 1),
  fc.constant(1e30),
  fc.integer({ min: -1000, max: 1000 }),
  fc.double({ noDefaultInfinity: false, noNaN: false }),
  fc.constantFrom(...WHITESPACE_ONLY_ARBS),
  fc.constantFrom(...PROTOTYPE_KEYS),
  fc.constantFrom(...REGEX_META_STRINGS),
  fc.constant("a\u0000b"),
  fc.constant("x".repeat(300)),
  fc.string({ maxLength: 40 }),
  fc.constant(Symbol("adversarial")),
  fc.constant(BigInt(42)),
  fc.constant(new Date(Number.NaN)),
  fc.constant(new Date(0)),
  fc.constant(/regex/),
);

const adversarialValueArb: fc.Arbitrary<unknown> = fc.oneof(
  adversarialPrimitiveArb,
  fc.array(adversarialPrimitiveArb, { maxLength: 5 }),
  fc.dictionary(
    fc.oneof(safeIdArb(1, 8), prototypeKeyArb),
    adversarialPrimitiveArb,
    { maxKeys: 5, noNullPrototype: true },
  ),
  fc.constant(Object.create(null) as Record<string, unknown>),
  fc.constant(JSON.parse('{"__proto__":{"polluted":true}}') as unknown),
);

function assertObjectPrototypeClean(): void {
  expect(Object.keys(Object.prototype)).toEqual([]);
  expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
}

function makePollutedJsonObject(
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const base = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":{"polluted":true}}',
  ) as Record<string, unknown>;
  return Object.assign(base, extra);
}

function collectOwnKeysDeep(value: unknown, seen = new Set<object>()): string[] {
  if (!value || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  const keys: string[] = [];
  for (const key of Object.keys(value)) {
    keys.push(key);
    keys.push(
      ...collectOwnKeysDeep((value as Record<string, unknown>)[key], seen),
    );
  }
  return keys;
}

const emailLocalArb = fc.string({
  unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
  minLength: 1,
  maxLength: 12,
});

const validEmailArb = fc
  .tuple(emailLocalArb, emailLocalArb)
  .map(([local, domain]) => `${local}@${domain}.example`);

const latinNameArb = fc.string({
  unit: fc.constantFrom(
    ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ '-".split(""),
  ),
  minLength: 1,
  maxLength: 20,
});

afterEach(() => {
  assertObjectPrototypeClean();
});

// ===========================================================================
// Cluster 1: Adversarial Zod Schemas, Field Settings & Signup Validation
// ===========================================================================

describe("Cluster 1: Adversarial Zod schemas, signup settings & validation boundaries", () => {
  const ALL_SCHEMAS: ReadonlyArray<readonly [string, z.ZodType]> = [
    ["policySlugSchema", policySlugSchema],
    ["signupFormSchema", signupFormSchema],
    ["fieldStateSchema", fieldStateSchema],
    ["contactMethodOptionInputSchema", contactMethodOptionInputSchema],
    ["tuteeContactConfigInputSchema", tuteeContactConfigInputSchema],
    ["surveyInput", surveyInput],
    ["signedInSurveyAnswersInput", signedInSurveyAnswersInput],
    ["surveyToken", surveyToken],
    ["legacySignupDeclineSnapshotSchema", legacySignupDeclineSnapshotSchema],
    ["roomReference", roomReference],
    ["captchaAction", captchaAction],
    ["captchaGrantInput", captchaGrantInput],
    ["personalScheduleReadInput", personalScheduleReadInput],
    ["auditFilters", auditFilters],
  ];

  it("safeParse never throws unhandled exceptions or pollutes Object.prototype on adversarial values across all schemas", () => {
    fc.assert(
      fc.property(adversarialValueArb, (input) => {
        for (const [name, schema] of ALL_SCHEMAS) {
          const result = schema.safeParse(input);
          expect(typeof result.success, name).toBe("boolean");
          if (!result.success) {
            expect(result.error).toBeInstanceOf(ZodError);
          }
        }
        assertObjectPrototypeClean();
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("surveyInput and signedInSurveyAnswersInput are idempotent on valid normalized payloads and enforce strict boundaries", () => {
    const validSurveyArb = fc.record({
      expectedTermId: fc.option(safeIdArb(1, 20), { nil: undefined }),
      firstName: fc.option(latinNameArb, { nil: undefined }),
      lastName: fc.option(latinNameArb, { nil: undefined }),
      preferredName: fc.option(latinNameArb, { nil: null }),
      alternativeNames: fc.option(
        fc.string({ maxLength: 30 }).filter((s) => !s.includes("\u0000")),
        { nil: null },
      ),
      englishName: fc.string({ maxLength: 40 }),
      preferredLatinName: fc.option(latinNameArb, { nil: undefined }),
      email: validEmailArb.map((e) => `  ${e.toUpperCase()}  `),
      phone: fc.option(fc.string({ maxLength: 20 }), { nil: undefined }),
      preferredContact: fc.string({ maxLength: 40 }),
      gradeLevel: fc.option(fc.string({ maxLength: 20 }), { nil: undefined }),
      firstChoiceId: safeIdArb(1, 20),
      secondChoiceId: fc.option(
        fc.oneof(safeIdArb(1, 20), fc.constant("   ")),
        { nil: undefined },
      ),
      slotIds: fc.array(safeIdArb(1, 12), { maxLength: 10 }),
      signatureName: fc.string({ maxLength: 30 }),
      agreed: fc.constant(true as const),
      policyRevision: safeIdArb(1, 20),
    });

    fc.assert(
      fc.property(validSurveyArb, (raw) => {
        const parsed = surveyInput.parse(raw);
        expect(parsed.email).toBe(parsed.email.toLowerCase());
        expect(parsed.email).toBe(parsed.email.trim());
        expect(parsed.secondChoiceId).not.toBe("");
        expect(surveyInput.parse(parsed)).toEqual(parsed);

        const signedInPayload = {
          expectedTermId: raw.expectedTermId ?? "term-1",
          phone: raw.phone,
          preferredContact: raw.preferredContact,
          gradeLevel: raw.gradeLevel,
          firstChoiceId: raw.firstChoiceId,
          secondChoiceId: raw.secondChoiceId,
          slotIds: raw.slotIds,
          signatureName: raw.signatureName,
          agreed: true as const,
          policyRevision: raw.policyRevision,
        };
        const parsedSignedIn = signedInSurveyAnswersInput.parse(signedInPayload);
        expect(signedInSurveyAnswersInput.parse(parsedSignedIn)).toEqual(
          parsedSignedIn,
        );

        // NUL bytes in name fields and agreed !== true must always fail
        expect(
          surveyInput.safeParse({ ...raw, firstName: "Alex\u0000Lin" }).success,
        ).toBe(false);
        expect(surveyInput.safeParse({ ...raw, agreed: false }).success).toBe(
          false,
        );
        expect(
          surveyInput.safeParse({
            ...raw,
            slotIds: Array.from({ length: 101 }, (_, i) => `s-${i}`),
          }).success,
        ).toBe(false);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("surveyToken, captchaGrantInput, policySlugSchema, captchaAction, and roomReference enforce exact contracts", () => {
    fc.assert(
      fc.property(
        hexStringArb(64),
        fc.constantFrom(...POLICY_SLUGS),
        fc.constantFrom(
          "tutee.submit" as const,
          "tutee.resend" as const,
          "viewer.start" as const,
          "crew.submit" as const,
          "crew.status" as const,
        ),
        safeIdArb(1, 40),
        (hex64, slug, action, roomId) => {
          expect(surveyToken.parse(hex64)).toBe(hex64);
          expect(surveyToken.safeParse(hex64.toUpperCase()).success).toBe(
            /[a-f]/.test(hex64) ? false : true,
          );
          expect(surveyToken.safeParse(`${hex64}a`).success).toBe(false);
          expect(surveyToken.safeParse(hex64.slice(0, 63)).success).toBe(false);

          expect(captchaGrantInput.parse(hex64)).toBe(hex64);
          expect(captchaGrantInput.parse(undefined)).toBeUndefined();
          expect(captchaGrantInput.safeParse(`${hex64}0`).success).toBe(false);

          expect(policySlugSchema.parse(slug)).toBe(slug);
          expect(roomReference.parse(roomId)).toBe(roomId);
          expect(roomReference.safeParse("").success).toBe(false);

          expect(captchaAction.parse(action)).toBe(action);
          const scene = captchaScene(
            {
              provider: "aliyun-v2",
              region: "cn",
              prefix: "p",
              scenes: { tutee: "scene-tutee", viewer: "scene-viewer" },
            },
            action,
          );
          expect(scene).toBe(
            action === "viewer.start" ? "scene-viewer" : "scene-tutee",
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("contactMethodOptionInputSchema, tuteeContactConfig, and Unicode prefix matching preserve invariants", () => {
    const methodIdArb = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,15}$/);

    fc.assert(
      fc.property(
        fc.uniqueArray(methodIdArb, {
          minLength: 1,
          maxLength: 6,
          selector: (id) => id.toLowerCase(),
        }),
        fc.oneof(
          fc.integer({ min: 0, max: 1000 }),
          fc.constant(-0),
          fc.constant(-1),
          fc.constant(1.5),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
          fc.constant(Number.MAX_SAFE_INTEGER + 1),
        ),
        fc.string({ maxLength: 30 }),
        (ids, rawVersion, rawNote) => {
          const methods = ids.map((id, i) => ({
            id,
            label: `Label ${i}`,
            requiresPhone: i % 2 === 0,
            sample: `Sample ${i}`,
          }));
          const validConfig = tuteeContactConfigInputSchema.parse({
            methods,
            phoneSample: "  555-0100  ",
            contactSample: "  evenings  ",
          });
          expect(tuteeContactConfigInputSchema.parse(validConfig)).toEqual(
            validConfig,
          );

          // Case-insensitive duplicate IDs must always be rejected
          const dup = [
            ...methods.slice(0, 1),
            {
              ...methods[0]!,
              id: methods[0]!.id.toUpperCase(),
              label: "Dup",
            },
          ];
          expect(
            tuteeContactConfigInputSchema.safeParse({ methods: dup }).success,
          ).toBe(false);

          // Version normalization rejects unsafe/negative/non-integer values and normalizes -0 to +0
          const stored = tuteeContactConfig({
            tuteeContact: {
              version: rawVersion,
              methods,
              phoneSample: "555-0100",
              contactSample: "evenings",
            },
          });
          expect(Number.isSafeInteger(stored.version)).toBe(true);
          expect(stored.version).toBeGreaterThanOrEqual(0);
          expect(Object.is(stored.version, -0)).toBe(false);
          if (
            typeof rawVersion === "number" &&
            Number.isSafeInteger(rawVersion) &&
            rawVersion >= 0
          ) {
            expect(stored.version).toBe(rawVersion === 0 ? 0 : rawVersion);
          } else {
            expect(stored.version).toBe(0);
          }

          // Inherited prototype fields never leak into tuteeContactConfig
          const inherited = {
            tuteeContact: Object.create({
              version: 99,
              methods,
              phoneSample: "leaked",
            }) as Record<string, unknown>,
          };
          expect(tuteeContactConfig(inherited).version).toBe(0);
          expect(tuteeContactConfig(inherited).phoneSample).toBe("");

          // createCustomContactMethodId always yields a unique schema-valid ID
          const newId = createCustomContactMethodId(rawNote, ids);
          expect(
            ids.map((x) => x.toLowerCase()).includes(newId.toLowerCase()),
          ).toBe(false);
          expect(
            contactMethodOptionInputSchema.safeParse({
              id: newId,
              label: "Custom",
              requiresPhone: false,
              sample: "",
            }).success,
          ).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Regression: Unicode case-folding length changes (Turkish İ -> i\u0307) must match and strip cleanly
    const unicodeConfig = tuteeContactConfig({
      tuteeContact: {
        version: 1,
        phoneSample: "",
        contactSample: "",
        methods: [
          { id: "istanbul", label: "İChat", requiresPhone: false, sample: "" },
          { id: "other", label: "", requiresPhone: false, sample: "" },
        ],
      },
    });
    const resolved = resolveContactMethods(unicodeConfig, {
      email: "Email",
      text: "Text",
      call: "Call",
      other: "Other",
    });
    expect(
      detectConfiguredContactMethod("i\u0307chat: after 4pm", resolved),
    ).toBe("istanbul");
    expect(
      stripConfiguredContactMethodPrefix("i\u0307chat: after 4pm", resolved),
    ).toBe("after 4pm");
    expect(
      applyConfiguredContactMethod("i\u0307chat: after 4pm", resolved[0]!, resolved),
    ).toBe("İChat: after 4pm");

    // Reverse Unicode length folding (label "i\u0307chat" matching input "İChat: after 4pm")
    const reverseUnicodeConfig = tuteeContactConfig({
      tuteeContact: {
        version: 1,
        phoneSample: "",
        contactSample: "",
        methods: [
          { id: "istanbul2", label: "i\u0307chat", requiresPhone: false, sample: "" },
          { id: "other", label: "", requiresPhone: false, sample: "" },
        ],
      },
    });
    const resolvedReverse = resolveContactMethods(reverseUnicodeConfig, {
      email: "Email",
      text: "Text",
      call: "Call",
      other: "Other",
    });
    expect(
      detectConfiguredContactMethod("İChat: after 4pm", resolvedReverse),
    ).toBe("istanbul2");
    expect(
      stripConfiguredContactMethodPrefix("İChat: after 4pm", resolvedReverse),
    ).toBe("after 4pm");
  });

  it("signupSettings, field normalizers, and demanded-slot invariants hold across arbitrary field configurations", () => {
    const fieldStateArb = fc.constantFrom<FieldState>(
      "hidden",
      "optional",
      "required",
    );

    fc.assert(
      fc.property(
        adversarialValueArb,
        fc.dictionary(
          fc.constantFrom(
            ...SIGNUP_FIELDS.tutee.map((f) => f.key),
            ...SIGNUP_FIELDS.tutor.map((f) => f.key),
          ),
          fieldStateArb,
          { noNullPrototype: true },
        ),
        fc.array(safeIdArb(1, 10), { maxLength: 6 }),
        fc.array(safeIdArb(1, 10), { maxLength: 6 }),
        fc.boolean(),
        (rawRoot, partialStates, selectedIds, availableIds, isAp) => {
          const parsed = signupSettings(rawRoot);
          for (const form of ["tutee", "tutor"] as const) {
            for (const field of SIGNUP_FIELDS[form]) {
              if (field.locked) {
                expect(parsed[form][field.key]).toBe("required");
              } else {
                expect(
                  fieldStateSchema.safeParse(parsed[form][field.key]).success,
                ).toBe(true);
              }
            }
          }
          expect(signupSettings(parsed)).toEqual(parsed);

          // Prototype keys never falsely appear required in fieldMissing
          for (const protoKey of PROTOTYPE_KEYS) {
            expect(fieldMissing(parsed.tutee, protoKey, "")).toBe(false);
          }

          // normalizeTuteeFields & normalizeTutorSubject are idempotent and hidden fields are never missing
          const tuteeInput = {
            gradeLevel: "10",
            phone: "555-0100",
            preferredContact: "Email",
            secondChoiceId: "sub-2",
            slotIds: ["s1"],
            signatureName: "Alex",
          };
          const normTutee = normalizeTuteeFields(tuteeInput, partialStates);
          expect(normalizeTuteeFields(normTutee, partialStates)).toEqual(
            normTutee,
          );
          for (const key of missingTuteeFields(normTutee, partialStates)) {
            expect(partialStates[key]).toBe("required");
          }

          const tutorRow: TutorSubjectFields = {
            subjectId: "math",
            taken: true,
            grade: "A",
            hasApScore: true,
            apScore: "5",
            selfStudied: true,
            selfStudyNote: "book",
          };
          const normTutor = normalizeTutorSubject(tutorRow, partialStates, isAp);
          expect(normalizeTutorSubject(normTutor, partialStates, isAp)).toEqual(
            normTutor,
          );
          for (const key of missingTutorSubject(normTutor, partialStates, isAp)) {
            expect(partialStates[key]).toBe("required");
          }

          // changeTutorSubjectRow preserves identity when unchanged and clears evidence when subject changes
          const emptyEvidence = {
            taken: undefined,
            grade: undefined,
            hasApScore: undefined,
            apScore: undefined,
            selfStudied: undefined,
            selfStudyNote: undefined,
          };
          expect(changeTutorSubjectRow(tutorRow, "math", emptyEvidence)).toBe(
            tutorRow,
          );
          expect(
            changeTutorSubjectRow(tutorRow, "physics", emptyEvidence),
          ).toEqual({ ...emptyEvidence, subjectId: "physics" });

          // Subject count & slot reconciliation invariants
          const reqCount = requiredSignupSubjectCount("tutee", partialStates);
          expect(reqCount).toBeGreaterThanOrEqual(1);
          expect(reqCount).toBeLessThanOrEqual(2);
          const subjects = availableIds.map((id) => ({ id }));
          expect(
            hasEnoughDistinctSubjects(subjects, "tutee", partialStates),
          ).toBe(new Set(availableIds).size >= reqCount);

          const reconciled = reconcileSelectedIds(selectedIds, availableIds);
          const availSet = new Set(availableIds);
          expect(reconciled.validIds.every((id) => availSet.has(id))).toBe(true);
          expect(reconciled.removedIds.every((id) => !availSet.has(id))).toBe(
            true,
          );
          expect(
            new Set([...reconciled.validIds, ...reconciled.removedIds]).size,
          ).toBe(reconciled.validIds.length + reconciled.removedIds.length);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("legacySignupDeclineSnapshotSchema round-trips valid snapshots and rejects extra/invalid boundaries", () => {
    const validSnapshotArb = fc.record({
      schemaVersion: fc.constant(1 as const),
      source: fc.record({
        id: safeIdArb(1, 16),
        englishName: fc.string({ maxLength: 30 }),
        firstName: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
        lastName: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
        preferredName: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
        legacyName: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
        alternativeNames: fc.option(fc.string({ maxLength: 20 }), {
          nil: null,
        }),
        email: fc.option(validEmailArb, { nil: null }),
        phone: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
        preferredContact: fc.option(fc.string({ maxLength: 20 }), {
          nil: null,
        }),
        notes: fc.option(fc.string({ maxLength: 40 }), { nil: null }),
        gradeLevel: fc.option(fc.string({ maxLength: 10 }), { nil: null }),
        academicallyGraduated: fc.boolean(),
        signupSource: fc.constantFrom(
          "SELF_SERVICE" as const,
          "STAFF" as const,
          "UNKNOWN" as const,
        ),
        intakeTermId: fc.option(safeIdArb(1, 12), { nil: null }),
        signupSubmittedAt: fc.option(
          boundedDateArb.map((d) => d.toISOString()),
          { nil: null },
        ),
        createdAt: boundedDateArb.map((d) => d.toISOString()),
        status: fc.constantFrom("PENDING" as const, "ACTIVE" as const),
        firstChoice: fc.option(
          fc.record({ id: safeIdArb(1, 12), name: fc.string({ maxLength: 20 }) }),
          { nil: null },
        ),
        secondChoice: fc.option(
          fc.record({ id: safeIdArb(1, 12), name: fc.string({ maxLength: 20 }) }),
          { nil: null },
        ),
        signedRulebook: fc.boolean(),
        signatureName: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
        signedAt: fc.option(
          boundedDateArb.map((d) => d.toISOString()),
          { nil: null },
        ),
      }),
      decisionPeriod: fc.record({
        id: safeIdArb(1, 12),
        name: fc.string({ maxLength: 20 }),
        schoolYear: fc.constant("25-26"),
        quarter: fc.constant("Q1"),
      }),
      availability: fc.array(
        fc.record({
          id: safeIdArb(1, 12),
          label: fc.string({ maxLength: 20 }),
          dayOfWeek: fc.integer({ min: 1, max: 7 }),
          startMin: fc.integer({ min: 0, max: 1380 }),
          endMin: fc.integer({ min: 1, max: 1440 }),
        }),
        { maxLength: 3 },
      ),
      ownership: fc.record({
        userId: fc.option(safeIdArb(1, 12), { nil: null }),
        retainedOwnerId: fc.option(safeIdArb(1, 12), { nil: null }),
        personId: fc.option(safeIdArb(1, 12), { nil: null }),
        historyIdentityRevision: fc.integer({ min: 0, max: 10_000 }),
      }),
      pairings: fc.array(
        fc.record({
          id: safeIdArb(1, 12),
          termId: safeIdArb(1, 12),
          subject: fc.string({ maxLength: 20 }),
          tutorId: safeIdArb(1, 12),
          tutorName: fc.string({ maxLength: 20 }),
          dayOfWeek: fc.integer({ min: 1, max: 7 }),
          startMin: fc.integer({ min: 0, max: 1380 }),
          endMin: fc.integer({ min: 1, max: 1440 }),
          scheduleConfirmed: fc.boolean(),
          removed: fc.boolean(),
        }),
        { maxLength: 2 },
      ),
    });

    fc.assert(
      fc.property(validSnapshotArb, boundedDateArb, (snapshot, resolvedAt) => {
        const parsed = legacySignupDeclineSnapshotSchema.parse(snapshot);
        expect(legacySignupDeclineSnapshotSchema.parse(parsed)).toEqual(parsed);

        const view = legacySignupDeclineView({
          termId: "term-1",
          resolvedAt,
          resolvedById: "admin-1",
          resolvedByName: "Admin",
          intakeSnapshot: {
            ...snapshot,
            clientKey: "secret-key",
            inputHash: "secret-hash",
          },
        });
        expect(view.state).toBe("DECLINED");
        expect("clientKey" in view.snapshot).toBe(false);
        expect("inputHash" in view.snapshot).toBe(false);

        expect(
          legacySignupDeclineSnapshotSchema.safeParse({
            ...snapshot,
            ownership: { ...snapshot.ownership, historyIdentityRevision: -1 },
          }).success,
        ).toBe(false);
        expect(
          legacySignupDeclineSnapshotSchema.safeParse({
            ...snapshot,
            schemaVersion: 2,
          }).success,
        ).toBe(false);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("student-signup slot demand, registration codes, password contract, and request email status hold exact bounds", () => {
    fc.assert(
      fc.property(
        fc.array(fc.option(safeIdArb(1, 8), { nil: null }), { maxLength: 5 }),
        fc.array(safeIdArb(1, 8), { maxLength: 3 }),
        fc.array(safeIdArb(1, 8), { maxLength: 6 }),
        safeIdArb(1, 8),
        (choices, dropped, slots, extraSlot) => {
          const demanded = demandedTuteeSubjectCount(choices, dropped);
          const minSlots = minimumTuteeAvailabilitySlots(choices, dropped);
          expect(minSlots).toBe(Math.max(1, demanded));

          // Adding another slot never flips hasEnough from true to false
          if (
            hasEnoughTuteeAvailabilitySlots(slots, choices, {
              droppedSubjectIds: dropped,
            })
          ) {
            expect(
              hasEnoughTuteeAvailabilitySlots([...slots, extraSlot], choices, {
                droppedSubjectIds: dropped,
              }),
            ).toBe(true);
          }
          // Dropping another subject never increases demanded count
          expect(
            demandedTuteeSubjectCount(choices, [...dropped, extraSlot]),
          ).toBeLessThanOrEqual(demanded);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.string({ maxLength: 40 }),
        fc.boolean(),
        fc.integer({ min: 0, max: PASSWORD_MAX_LENGTH + 20 }),
        (rawCode, preserveLegacy, pwdLen) => {
          const n1 = normalizeRegCode(rawCode);
          expect(normalizeRegCode(n1)).toBe(n1);
          expect(normalizeEmailCode(rawCode)).toBe(n1);
          const d1 = normalizeRegCodeDraft(rawCode, preserveLegacy);
          expect(normalizeRegCodeDraft(d1, preserveLegacy)).toBe(d1);
          expect(isEmailCodeFormat(rawCode)).toBe(
            /^(?:[0-9]{4}|[0-9A-Z]{5}|[0-9A-F]{6}|[0-9A-F]{12})$/.test(n1),
          );

          const pwd = "a".repeat(pwdLen);
          const err = newPasswordLengthError(pwd);
          if (pwdLen < NEW_PASSWORD_MIN_LENGTH || pwdLen > PASSWORD_MAX_LENGTH) {
            expect(err).toBeTypeOf("string");
          } else {
            expect(err).toBeNull();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    for (const kind of REGISTRATION_KINDS) {
      expect(isManagementCode(kind)).toBe(
        kind === "ADMIN" || kind === "COORDINATOR",
      );
    }
    for (const proto of PROTOTYPE_KEYS) {
      expect(isManagementCode(proto)).toBe(false);
    }

    fc.assert(
      fc.property(validEmailArb, fc.boolean(), (email, verified) => {
        expect(requestEmailStatus("   ", { email, emailVerifiedAt: new Date() })).toBeNull();
        expect(
          requestEmailStatus(`  ${email.toUpperCase()} `, {
            email,
            emailVerifiedAt: verified ? new Date() : null,
          }),
        ).toBe(verified ? "verified" : "unverified");
        expect(
          requestEmailStatus(email, { email, emailVerifiedAt: undefined }),
        ).toBe("unknown");
        expect(
          requestEmailStatus(email, {
            email: `other-${email}`,
            emailVerifiedAt: new Date(),
          }),
        ).toBe("unknown");
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ===========================================================================
// Cluster 2: Pagination Cursors, Audit Filters & UTC Instant Normalization
// ===========================================================================

describe("Cluster 2: Pagination cursors, audit filters & UTC review instants", () => {
  it("personalScheduleReadInput enforces cursor/limit/view boundaries and is idempotent", () => {
    const validCursorArb = fc.record({
      at: boundedDateArb,
      id: safeIdArb(1, 40),
    });

    fc.assert(
      fc.property(
        fc.constantFrom("upcoming" as const, "history" as const, "all" as const),
        fc.integer({ min: 1, max: 50 }),
        fc.boolean(),
        fc.option(validCursorArb, { nil: undefined }),
        fc.option(validCursorArb, { nil: undefined }),
        (view, limit, includeSummary, cursor, taskCursor) => {
          const parsed = personalScheduleReadInput.parse({
            view,
            limit,
            includeSummary,
            cursor,
            taskCursor,
          });
          expect(personalScheduleReadInput.parse(parsed)).toEqual(parsed);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Invalid limits, non-finite numbers, invalid Dates, oversized/empty cursor IDs must all fail
    const badInputs: unknown[] = [
      { limit: 0 },
      { limit: -1 },
      { limit: -0 },
      { limit: 51 },
      { limit: 1.5 },
      { limit: Number.NaN },
      { limit: Number.POSITIVE_INFINITY },
      { limit: Number.MAX_SAFE_INTEGER + 1 },
      { view: "__proto__" },
      { cursor: { at: new Date(Number.NaN), id: "ok" } },
      { cursor: { at: "2026-01-01T00:00:00Z", id: "ok" } },
      { cursor: { at: new Date(), id: "" } },
      { cursor: { at: new Date(), id: "x".repeat(201) } },
      { taskCursor: { at: new Date(Number.NaN), id: "ok" } },
      { taskCursor: { at: new Date(), id: "" } },
    ];
    for (const bad of badInputs) {
      expect(personalScheduleReadInput.safeParse(bad).success).toBe(false);
    }
  });

  it("personalSchedulePage cursor iteration partitions an ordered dataset exactly once with zero duplicates or gaps", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            at: boundedDateArb,
            id: safeIdArb(1, 16),
          }),
          { minLength: 0, maxLength: 35 },
        ),
        fc.integer({ min: 1, max: 10 }),
        (rawRows, limit) => {
          // Deduplicate by (at, id) and establish strict ascending (at, id) order
          const uniqueMap = new Map<string, { at: Date; id: string }>();
          for (const row of rawRows) {
            uniqueMap.set(`${row.at.getTime()}:${row.id}`, row);
          }
          const ordered = [...uniqueMap.values()].sort(
            (a, b) =>
              a.at.getTime() - b.at.getTime() ||
              (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          );

          const collected: { at: Date; id: string }[] = [];
          let cursor: { at: Date; id: string } | null = null;
          let steps = 0;
          do {
            steps += 1;
            expect(steps).toBeLessThanOrEqual(ordered.length + 2);
            const activeCursor = cursor;
            const remaining: { at: Date; id: string }[] = activeCursor
              ? ordered.filter(
                  (row) =>
                    row.at.getTime() > activeCursor.at.getTime() ||
                    (row.at.getTime() === activeCursor.at.getTime() &&
                      row.id > activeCursor.id),
                )
              : ordered;
            const fetched = remaining.slice(0, limit + 1);
            const page = personalSchedulePage(fetched, limit, (r) => ({
              at: r.at,
              id: r.id,
            }));
            expect(page.items.length).toBeLessThanOrEqual(limit);
            expect(page.pageInfo.hasMore).toBe(fetched.length > limit);
            expect(page.pageInfo.nextCursor !== null).toBe(
              page.pageInfo.hasMore && page.items.length > 0,
            );
            if (page.pageInfo.nextCursor) {
              // Every emitted cursor must pass the Zod input schema cleanly
              expect(
                personalScheduleReadInput.safeParse({
                  limit,
                  cursor: page.pageInfo.nextCursor,
                }).success,
              ).toBe(true);
            }
            collected.push(...page.items);
            cursor = page.pageInfo.nextCursor;
          } while (cursor !== null);

          expect(collected).toEqual(ordered);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("auditFilters rejects inverted date windows and auditWhere isolates observer search from hidden action text", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        boundedDateArb,
        fc.string({ maxLength: 40 }),
        fc.boolean(),
        (d1, d2, search, observer) => {
          const parsed = auditFilters.safeParse({
            from: d1,
            until: d2,
            search,
          });
          if (d1 < d2) {
            expect(parsed.success).toBe(true);
            if (parsed.success) {
              const where = auditWhere(parsed.data, observer);
              if (parsed.data.search) {
                if (observer) {
                  expect(where.action).toBeUndefined();
                  expect(Array.isArray(where.OR)).toBe(true);
                } else {
                  expect(where.OR).toBeUndefined();
                  expect(where.action).toEqual({
                    contains: parsed.data.search,
                    mode: "insensitive",
                  });
                }
              }
            }
          } else {
            expect(parsed.success).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("reviewInstant and reviewInstantValue normalize 0..9 fractional-digit Postgres UTC timestamps independently of host timezone and are idempotent", () => {
    const fracArb = fc.oneof(
      fc.constant(""),
      fc
        .integer({ min: 1, max: 9 })
        .chain((len) =>
          fc
            .string({
              unit: fc.constantFrom(..."0123456789".split("")),
              minLength: len,
              maxLength: len,
            })
            .map((digits) => `.${digits}`),
        ),
    );

    fc.assert(
      fc.property(boundedDateArb, fracArb, (date, frac) => {
        const base = date.toISOString().slice(0, 19); // YYYY-MM-DDTHH:mm:ss
        const pgLocalLike = `${base}${frac}`;
        const expected = new Date(`${pgLocalLike}Z`).toISOString();

        expect(reviewInstant(pgLocalLike).toISOString()).toBe(expected);
        const once = reviewInstantValue(pgLocalLike);
        expect(once).toBe(expected);
        expect(reviewInstantValue(once)).toBe(once);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Calendar-only dates and arbitrary non-ISO strings pass through unchanged
    fc.assert(
      fc.property(
        fc.oneof(
          isoDateKeyArb,
          fc.constant(null),
          fc.constant(undefined),
          fc.integer(),
          fc.string({ maxLength: 30 }).filter((s) => !/^\d{4}-\d{2}-\d{2}T/.test(s)),
        ),
        (val) => {
          expect(reviewInstantValue(val)).toBe(val);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ===========================================================================
// Cluster 3: Search/Filter Parsers, Comparators, Collators & Query Keys
// ===========================================================================

describe("Cluster 3: Search/filter parsers, strict weak orderings, collators & query keys", () => {
  it("normalizeSearchText is idempotent, NFD/NFC invariant, and regex-metacharacter safe", () => {
    const unicodeTextArb = fc.oneof(
      fc.string({ maxLength: 50 }),
      fc.constantFrom(...REGEX_META_STRINGS),
      fc.constantFrom(
        "José García",
        "Jose\u0301 Garcia\u0301",
        "张小明",
        "  ALICE\t\u00A0SMITH  ",
        "İSTANBUL",
        "Straße",
        "ΟΔΥΣΣΕΥΣ",
      ),
    );

    fc.assert(
      fc.property(unicodeTextArb, (s) => {
        const norm = normalizeSearchText(s);
        expect(normalizeSearchText(norm)).toBe(norm);
        expect(normalizeSearchText(s.normalize("NFD"))).toBe(
          normalizeSearchText(s.normalize("NFC")),
        );
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("buildPersonSearchTerms + matchesNormalizedSearchTerms is strictly equivalent to matchesPersonSearch and monotone in query length", () => {
    const personArb: fc.Arbitrary<SearchablePerson> = fc.record({
      englishName: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
      legacyName: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
      firstName: fc.option(fc.string({ maxLength: 15 }), { nil: null }),
      lastName: fc.option(fc.string({ maxLength: 15 }), { nil: null }),
      preferredName: fc.option(fc.string({ maxLength: 15 }), { nil: null }),
      alternativeNames: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
    });

    fc.assert(
      fc.property(
        personArb,
        fc.array(fc.option(fc.string({ maxLength: 20 }), { nil: null }), {
          maxLength: 3,
        }),
        fc.oneof(
          fc.string({ maxLength: 25 }),
          fc.constantFrom(...REGEX_META_STRINGS),
          fc.constantFrom(...WHITESPACE_ONLY_ARBS),
        ),
        (person, identifiers, query) => {
          const direct = matchesPersonSearch(person, query, identifiers);
          const terms = buildPersonSearchTerms(person, identifiers);
          const indexed = matchesNormalizedSearchTerms(
            terms,
            normalizeSearchText(query),
          );
          expect(indexed).toBe(direct);

          // Empty / whitespace-only query always matches
          if (!normalizeSearchText(query)) {
            expect(direct).toBe(true);
          }
          // Substring monotonicity: any substring of a matching normalized query also matches
          const normQ = normalizeSearchText(query);
          if (direct && normQ.length >= 2) {
            expect(
              matchesPersonSearch(
                person,
                normQ.slice(0, Math.floor(normQ.length / 2)),
                identifiers,
              ),
            ).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("application filters satisfy subset monotonicity and sortApplications obeys stability, missing-last, and malformed-locale safety", () => {
    const appArb = fc.record({
      id: safeIdArb(1, 10),
      name: fc.oneof(
        fc.string({ maxLength: 20 }),
        fc.constantFrom("Alex", "alex", "Tutor 2", "Tutor 10", "张三", "李四"),
      ),
      email: validEmailArb,
      status: fc.constantFrom("PENDING", "INTERVIEW", "ACCEPTED", "REJECTED"),
      type: fc.constantFrom("INITIAL", "ADDITIONAL_SUBJECT"),
      subjectIntents: fc.array(
        fc.record({
          subjectId: fc.constantFrom("math", "physics", "chem", "bio"),
        }),
        { maxLength: 3 },
      ),
      createdAt: fc.oneof(
        boundedDateArb,
        boundedDateArb.map((d) => d.toISOString()),
        fc.constant(null),
        fc.constant(""),
        fc.constant("invalid"),
        fc.constant(new Date(Number.NaN)),
      ),
      interviewCompletedAt: fc.oneof(
        boundedDateArb,
        boundedDateArb.map((d) => d.toISOString()),
        fc.constant(null),
        fc.constant(""),
        fc.constant("invalid"),
        fc.constant(new Date(Number.NaN)),
      ),
      identityNeedsReview: fc.option(fc.boolean(), { nil: undefined }),
    });

    const filterArb: fc.Arbitrary<ApplicationFilters> = fc.record({
      search: fc.constantFrom("", "Alex", "tutor", "zhang", " "),
      status: fc.constantFrom("", "PENDING", "INTERVIEW", "ACCEPTED"),
      type: fc.constantFrom("", "INITIAL", "ADDITIONAL_SUBJECT"),
      subjectId: fc.constantFrom("", "math", "physics"),
      completion: fc.constantFrom(...APPLICATION_COMPLETIONS),
      identity: fc.constantFrom(...APPLICATION_IDENTITIES),
      sort: fc.constantFrom(...APPLICATION_SORTS),
    });

    fc.assert(
      fc.property(
        fc.array(appArb, { maxLength: 16 }),
        filterArb,
        fc.constantFrom<ApplicationSort>(...APPLICATION_SORTS),
        fc.constantFrom("en", "zh-CN", "zh_CN", "", "not_a_valid_locale", "123"),
        (apps, filters, sort, locale) => {
          // Tightening any single filter dimension from emptyApplicationFilters can only shrink matches
          const baseMatched = apps.filter((a) =>
            matchesApplicationFilters(a, emptyApplicationFilters),
          );
          expect(baseMatched).toHaveLength(apps.length);
          const filtered = apps.filter((a) =>
            matchesApplicationFilters(a, filters),
          );
          expect(filtered.length).toBeLessThanOrEqual(baseMatched.length);

          // sortApplications never mutates, preserves exact multiset, never throws on bad locales
          const snapshot = [...apps];
          const sorted = sortApplications(apps, sort, locale);
          expect(apps).toEqual(snapshot);
          expect(sorted).toHaveLength(apps.length);
          expect(new Set(sorted)).toEqual(new Set(apps));

          // Idempotency of sorting
          expect(sortApplications(sorted, sort, locale)).toEqual(sorted);

          // Missing / invalid timestamps always sort strictly after valid timestamps regardless of ASC/DESC
          if (sort.startsWith("CREATED_") || sort.startsWith("COMPLETED_")) {
            const field = sort.startsWith("COMPLETED_")
              ? "interviewCompletedAt"
              : "createdAt";
            let seenNull = false;
            for (const row of sorted) {
              const raw = row[field];
              const ms =
                raw == null || raw === ""
                  ? Number.NaN
                  : raw instanceof Date
                    ? raw.getTime()
                    : Date.parse(raw);
              const isValid = Number.isFinite(ms);
              if (seenNull) {
                expect(isValid).toBe(false);
              }
              if (!isValid) seenNull = true;
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("user-filters parsing, normalization, indexed equivalence, exclusion priority & sibling isolation hold universally", () => {
    const selectionArb: fc.Arbitrary<Selection> = fc.record({
      include: fc.array(
        fc.constantFrom(
          "HEAD",
          "ADMIN",
          "COORDINATOR",
          "TUTOR",
          "STUDENT",
          "VIEWER",
          "ACTIVE",
          "PENDING",
          "ARCHIVED",
          "registered",
          "setup",
          "none",
          "__none__",
        ),
        { maxLength: 3 },
      ),
      exclude: fc.array(
        fc.constantFrom(
          "HEAD",
          "ADMIN",
          "TUTOR",
          "STUDENT",
          "ACTIVE",
          "ARCHIVED",
          "registered",
          "setup",
          "none",
        ),
        { maxLength: 2 },
      ),
    });

    const userFiltersArb: fc.Arbitrary<UserFilters> = fc.record({
      role: selectionArb,
      status: selectionArb,
      account: selectionArb,
      showPastTutors: fc.boolean(),
      showUnverified: fc.boolean(),
    });

    const memberArb: fc.Arbitrary<UserFilterMember> = fc.record({
      role: fc.constantFrom(
        "HEAD",
        "ADMIN",
        "COORDINATOR",
        "TUTOR",
        "STUDENT",
        "VIEWER",
        null,
      ),
      tutorStatus: fc.constantFrom(
        "ACTIVE",
        "PENDING",
        "OPTED_OUT",
        "ARCHIVED",
        "GRADUATED",
        "TRANSFERRED",
        null,
      ),
      account: fc.constantFrom("registered", "setup", "invited", "none"),
      tutorId: fc.option(safeIdArb(1, 8), { nil: null }),
      tutorAccessRevoked: fc.boolean(),
      tuteeMember: fc.boolean(),
      canTranslate: fc.boolean(),
      crewStatus: fc.constantFrom("ACTIVE", "OPTED_OUT", null),
      userId: fc.option(safeIdArb(1, 8), { nil: null }),
      emailVerifiedAt: fc.option(boundedDateArb, { nil: null }),
      currentTutee: fc.boolean(),
      hasTuteeHistory: fc.boolean(),
      hasTutorHistory: fc.boolean(),
      name: fc.constantFrom("Alice Chen", "Bob Li", "José García", "张小明"),
      email: fc.option(validEmailArb, { nil: null }),
    });

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.string({ maxLength: 80 }),
          fc.constant('{"__proto__":{"polluted":true},"showPastTutors":true}'),
          fc.constant("[1,2,3]"),
          userFiltersArb.map((f) => JSON.stringify(f)),
        ),
        memberArb,
        memberArb,
        userFiltersArb,
        fc.constantFrom("", "alice", "BOB", "Jose\u0301", "  张小明  ", "[("),
        (rawJson, m1, m2, filters, search) => {
          // parseUserFilters never throws and always produces a fixed point of normalizeUserFilters
          const parsed = parseUserFilters(rawJson);
          expect(normalizeUserFilters(parsed)).toEqual(parsed);
          if (!isTutorStatusApplicable(parsed.role)) {
            expect(parsed.status).toEqual({ include: [], exclude: [] });
          }

          // matchesSelection: exclusion always wins over inclusion
          for (const val of [m1.role, m1.account, ...PROTOTYPE_KEYS]) {
            const key = val ?? "__none__";
            if (filters.role.exclude.includes(key)) {
              expect(matchesSelection(val, filters.role)).toBe(false);
            }
          }

          // Exact equivalence between indexed and direct evaluation
          const group = { ...m1, directoryMembers: [m1, m2] };
          const indexed = indexUserFilterRow(group);
          expect(
            matchesIndexedUserFilters(
              indexed,
              filters,
              normalizeSearchText(search),
            ),
          ).toBe(matchesUserFilters(group, filters, search));

          // Sibling isolation: group matches iff at least one individual member matches on its own
          const m1Matches = matchesUserFilters(m1, filters, search);
          const m2Matches = matchesUserFilters(m2, filters, search);
          expect(matchesUserFilters(group, filters, search)).toBe(
            m1Matches || m2Matches,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("locale-collator satisfies strict weak ordering laws, bounded LRU cache size, and invalid-locale resilience", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 20 }),
        fc.string({ maxLength: 20 }),
        fc.string({ maxLength: 20 }),
        fc.constantFrom(
          undefined,
          "en",
          "en-US",
          "zh-CN",
          "zh_CN",
          "",
          "invalid_locale_$$$",
          "123",
        ),
        (a, b, c, locale) => {
          expect(compareLocaleStrings(a, a, locale)).toBe(0);
          const ab = Math.sign(compareLocaleStrings(a, b, locale));
          const ba = Math.sign(compareLocaleStrings(b, a, locale));
          expect(ab + ba).toBe(0);
          const bc = Math.sign(compareLocaleStrings(b, c, locale));
          const ac = Math.sign(compareLocaleStrings(a, c, locale));
          if (ab <= 0 && bc <= 0) {
            expect(ac).toBeLessThanOrEqual(0);
          }
          if (ab >= 0 && bc >= 0) {
            expect(ac).toBeGreaterThanOrEqual(0);
          }
          expect(_collatorCacheSizeForTests()).toBeLessThanOrEqual(
            MAX_COLLATOR_CACHE_ENTRIES,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Underscore locale tag normalizes to the same cached collator as BCP-47 hyphen form
    expect(getLocaleCollator("zh_CN")).toBe(getLocaleCollator("zh-CN"));

    // High-cardinality malformed locales never grow the cache past MAX_COLLATOR_CACHE_ENTRIES
    for (let i = 0; i < 40; i += 1) {
      expect(() => getLocaleCollator(`bad locale ${i}!!`)).not.toThrow();
    }
    expect(_collatorCacheSizeForTests()).toBeLessThanOrEqual(
      MAX_COLLATOR_CACHE_ENTRIES,
    );
  });

  it("sortTutorSubjectRows and bySignupPriority satisfy strict ordering, stability & invalid-Date transitivity", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: safeIdArb(1, 8),
            qualified: fc.boolean(),
            willing: fc.constantFrom(true, false, null),
          }),
          { maxLength: 20 },
        ),
        (rows) => {
          const rank = (r: { qualified: boolean; willing: boolean | null }) =>
            !r.qualified
              ? 3
              : r.willing === true
                ? 0
                : r.willing === false
                  ? 1
                  : 2;
          const sorted = sortTutorSubjectRows(rows);
          expect(sortTutorSubjectRows(sorted)).toEqual(sorted);
          for (let i = 1; i < sorted.length; i += 1) {
            expect(rank(sorted[i - 1]!)).toBeLessThanOrEqual(rank(sorted[i]!));
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Regression: bySignupPriority must be permutation-invariant and transitive even with Invalid Dates
    const rowArb = fc.record({
      id: safeIdArb(1, 10),
      submittedAt: fc.oneof(boundedDateArb, fc.constant(new Date(Number.NaN))),
      priorityAt: fc.option(
        fc.oneof(boundedDateArb, fc.constant(new Date(Number.NaN))),
        { nil: null },
      ),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(rowArb, {
          minLength: 0,
          maxLength: 15,
          selector: (r) => r.id,
        }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 15,
          maxLength: 15,
        }),
        (rows, keys) => {
          const permuted = permuteWithKeys(rows, keys);
          const sortedA = bySignupPriority(rows);
          const sortedB = bySignupPriority(permuted);
          expect(sortedA.map((r) => r.id)).toEqual(sortedB.map((r) => r.id));

          // Invalid dates must always appear strictly after all valid dates
          let seenInvalid = false;
          for (const row of sortedA) {
            const valid = Number.isFinite(
              new Date(row.priorityAt ?? row.submittedAt).getTime(),
            );
            if (seenInvalid) expect(valid).toBe(false);
            if (!valid) seenInvalid = true;
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // signupRequestGroup & signupSourceLabel precedence invariants
    fc.assert(
      fc.property(
        fc.constantFrom("OPEN", "ABORTED", "RECALLED", "INVALID_REJECTED"),
        fc.array(safeIdArb(1, 6), { maxLength: 3 }),
        fc.array(safeIdArb(1, 6), { maxLength: 3 }),
        fc.boolean(),
        fc.boolean(),
        (state, subjects, assigned, invalid, needsReview) => {
          const tab = signupRequestGroup(state, subjects, assigned, {
            invalid,
            needsReview,
          });
          if (needsReview) expect(tab).toBe("reviews");
          else if (state !== "OPEN" || invalid) expect(tab).toBe("processed");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
    expect(signupSourceLabel("STAFF")).toBe("manualSource");
    expect(signupSourceLabel("SELF_SERVICE")).toBe("selfServiceSource");
    expect(signupSourceLabel("__proto__")).toBe("unknownSource");
  });

  it("trpcQueryKey, trpcProcedureKey, and trpcRouterPredicate never throw on hostile/malformed inputs", () => {
    fc.assert(
      fc.property(
        adversarialValueArb,
        fc.array(safeIdArb(1, 10), { minLength: 1, maxLength: 4 }),
        adversarialValueArb,
        safeIdArb(1, 10),
        (proc, fallbackPath, input, router) => {
          const qk = trpcQueryKey(proc, fallbackPath, input);
          expect(Array.isArray(qk)).toBe(true);
          expect(qk.length).toBeGreaterThan(0);

          const pk = trpcProcedureKey(proc, fallbackPath);
          expect(Array.isArray(pk)).toBe(true);
          expect(pk.length).toBeGreaterThan(0);

          const pred = trpcRouterPredicate(router);
          expect(pred({ queryKey: [[router, "op"], { type: "query" }] })).toBe(
            true,
          );
          expect(pred({ queryKey: [[`${router}_other`, "op"]] })).toBe(false);
          // Hostile non-array queryKey (including array-like objects and null) must never match or throw
          expect(
            pred({
              queryKey: { 0: [router] } as unknown as readonly unknown[],
            }),
          ).toBe(false);
          expect(
            pred({ queryKey: null as unknown as readonly unknown[] }),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ===========================================================================
// Cluster 4: deepMerge & isPlainRecord — Prototype Pollution, Immutability & Cycles
// ===========================================================================

describe("Cluster 4: deepMerge & isPlainRecord prototype safety, immutability & algebraic laws", () => {
  const leafArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.string({ maxLength: 16 }),
    fc.integer({ min: -100, max: 100 }),
    fc.boolean(),
    fc.constant(null),
    fc.array(fc.integer({ min: 0, max: 10 }), { maxLength: 3 }),
  );

  const plainRecordArb: fc.Arbitrary<Record<string, unknown>> = fc.letrec(
    (tie) => ({
      node: fc.dictionary(
        fc.oneof(safeIdArb(1, 6), prototypeKeyArb),
        fc.oneof(
          { depthSize: "small", withCrossShrink: true },
          leafArb,
          tie("node"),
        ),
        { maxKeys: 4, noNullPrototype: true },
      ),
    }),
  ).node;

  it("isPlainRecord distinguishes plain records from arrays, primitives, and built-in/custom instances", () => {
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord(Object.create(null))).toBe(true);
    expect(isPlainRecord(JSON.parse('{"a":1}'))).toBe(true);

    class CustomBox {
      a = 1;
    }
    const nonPlain: unknown[] = [
      null,
      undefined,
      true,
      42,
      "str",
      Symbol("s"),
      BigInt(1),
      () => undefined,
      [],
      [1, 2],
      new Date(),
      /abc/,
      new Map(),
      new Set(),
      new CustomBox(),
      Object.create({ inherited: 1 }),
    ];
    for (const v of nonPlain) {
      expect(isPlainRecord(v)).toBe(false);
    }
  });

  it("deepMerge strips UNSAFE_KEYS from both base and override at every depth without polluting Object.prototype or mutating inputs", () => {
    fc.assert(
      fc.property(plainRecordArb, plainRecordArb, (rawBase, rawOverride) => {
        const base = makePollutedJsonObject({
          ...rawBase,
          nested: makePollutedJsonObject({ keep: "base" }),
        });
        const override = makePollutedJsonObject({
          ...rawOverride,
          nested: makePollutedJsonObject({ extra: "override" }),
        });
        const baseBefore = JSON.stringify(base);
        const overrideBefore = JSON.stringify(override);

        const merged = deepMerge(base, override);

        assertObjectPrototypeClean();
        // Neither base nor override was mutated
        expect(JSON.stringify(base)).toBe(baseBefore);
        expect(JSON.stringify(override)).toBe(overrideBefore);

        // No unsafe key survives at ANY depth in the merged output
        const allKeys = collectOwnKeysDeep(merged);
        for (const unsafe of UNSAFE_KEYS) {
          expect(allKeys).not.toContain(unsafe);
        }

        // Mutating nested merged object never leaks back into base or override
        if (isPlainRecord(merged.nested)) {
          merged.nested.mutated = true;
          expect(
            (base.nested as Record<string, unknown>).mutated,
          ).toBeUndefined();
          expect(
            (override.nested as Record<string, unknown>).mutated,
          ).toBeUndefined();
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("deepMerge satisfies identity, idempotency, associativity, non-plain preservation, and cycle termination", () => {
    const cleanRecordArb: fc.Arbitrary<Record<string, unknown>> = fc.letrec(
      (tie) => ({
        node: fc.dictionary(
          safeIdArb(1, 5),
          fc.oneof({ depthSize: "small" }, leafArb, tie("node")),
          { maxKeys: 3, noNullPrototype: true },
        ),
      }),
    ).node;

    fc.assert(
      fc.property(cleanRecordArb, cleanRecordArb, cleanRecordArb, (a, b, c) => {
        expect(deepMerge(a, {})).toEqual(a);
        expect(deepMerge({}, a)).toEqual(a);
        expect(deepMerge(a, a)).toEqual(a);
        expect(deepMerge(deepMerge(a, b), c)).toEqual(
          deepMerge(a, deepMerge(b, c)),
        );
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Non-plain objects (Date, RegExp, Map, Set) are preserved as leaves instead of flattened to {}
    const d1 = new Date("2025-01-01T00:00:00.000Z");
    const d2 = new Date("2026-06-01T00:00:00.000Z");
    const re = /abc/i;
    const m = new Map([["k", 1]]);
    const mergedSpecial = deepMerge(
      { date: d1, re, kept: new Set([1]) },
      { date: d2, map: m },
    );
    expect(mergedSpecial.date).toBe(d2);
    expect(mergedSpecial.re).toBe(re);
    expect(mergedSpecial.map).toBe(m);
    expect(mergedSpecial.kept).toBeInstanceOf(Set);

    // Cyclic base and cyclic override terminate without RangeError
    const cycBase: Record<string, unknown> = { a: 1 };
    cycBase.self = cycBase;
    const cycOverride: Record<string, unknown> = { b: 2 };
    cycOverride.self = cycOverride;
    const cycMerged = deepMerge(cycBase, cycOverride);
    expect(cycMerged.a).toBe(1);
    expect(cycMerged.b).toBe(2);
    assertObjectPrototypeClean();
  });
});

// ===========================================================================
// Cluster 5: tRPC Error Formatter, PG Error Walker & Client Error Normalizers
// ===========================================================================

describe("Cluster 5: tRPC error formatter, PG error walker & error normalizers", () => {
  it("humanizeValidationIssue and validationSummary never leak strict key names, regexes, enum options, or raw int bounds", () => {
    fc.assert(
      fc.property(
        safeIdArb(3, 18),
        safeIdArb(3, 18),
        fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, 1e21, -1e21, 1.5),
        (secretKey, secretToken, badNum) => {
          const strictRes = z
            .object({ ok: z.string() })
            .strict()
            .safeParse({ ok: "v", [secretKey]: secretToken });
          expect(strictRes.success).toBe(false);
          if (!strictRes.success) {
            const summary = validationSummary(strictRes.error);
            expect(summary).not.toContain(secretKey);
            expect(summary).not.toContain(secretToken);
            expect(summary).not.toContain("Unrecognized");
          }

          const intRes = z.object({ n: z.number().int().min(1).max(10) }).safeParse({
            n: badNum,
          });
          expect(intRes.success).toBe(false);
          if (!intRes.success) {
            const summary = validationSummary(intRes.error);
            expect(summary).not.toContain("expected int");
            expect(summary).not.toContain("expected number");
            expect(summary).not.toContain("Too big:");
            expect(summary).not.toContain("Too small:");
          }

          const prefixRes = z
            .object({ s: z.string().startsWith(secretToken) })
            .safeParse({ s: "mismatch" });
          expect(prefixRes.success).toBe(false);
          if (!prefixRes.success) {
            const summary = validationSummary(prefixRes.error);
            expect(summary).not.toContain(secretToken);
            expect(summary).toContain("Invalid format");
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // humanizeValidationIssue handles arbitrary strings without throwing
    fc.assert(
      fc.property(fc.string({ maxLength: 100 }), (raw) => {
        const out = humanizeValidationIssue(raw);
        expect(typeof out).toBe("string");
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // End-to-end Zod -> validationSummary -> localizeAccountError -> localizeAccountErrorOrFallback idempotency across all 7 non-English locales
    fc.assert(
      fc.property(
        fc.constantFrom(...NON_EN_LOCALES),
        fc.integer({ min: 2, max: 50 }),
        fc.integer({ min: 1, max: 10 }),
        (locale, minChars, maxItems) => {
          const schema = z
            .object({
              title: z.string().min(minChars),
              items: z.array(z.string()).max(maxItems),
              count: z.number().int().min(1).max(10),
            })
            .strict();
          const parsed = schema.safeParse({
            title: "x",
            items: Array.from({ length: maxItems + 1 }, () => "a"),
            count: 1e21,
            extraSecretField: "leak",
          });
          expect(parsed.success).toBe(false);
          if (!parsed.success) {
            const summary = validationSummary(parsed.error);
            expect(summary).not.toContain("extraSecretField");
            expect(summary).not.toContain("expected int");

            const localized = localizeAccountError(summary, locale);
            expect(localized).not.toBe(summary);
            expect(isKnownLocalizedAccountError(localized, locale)).toBe(true);
            expect(
              localizeAccountErrorOrFallback(localized, locale, "FB"),
            ).toBe(localized);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("formatTRPCErrorShape redacts INTERNAL_SERVER_ERROR message, zodError, validationSummary, and stack in production", async () => {
    vi.resetModules();
    vi.doMock("~/env", () => ({ env: { NODE_ENV: "production" } }));
    try {
      const { formatTRPCErrorShape: formatProd } = await import(
        "~/server/api/error-formatter"
      );

      fc.assert(
        fc.property(safeIdArb(4, 20), safeIdArb(4, 20), (secretField, secretDetail) => {
          const internalZod = new ZodError([
            {
              code: "custom",
              path: [secretField],
              message: `Internal DB secret ${secretDetail}`,
            },
          ]);
          const formatted = formatProd(
            {
              message: `SQL SELECT * FROM ${secretField}`,
              data: {
                code: "INTERNAL_SERVER_ERROR",
                stack: `Error: boom\n    at secretFile.ts:42`,
              },
            },
            { code: "INTERNAL_SERVER_ERROR", cause: internalZod },
          );
          expect(formatted.message).toBe("An unexpected error occurred.");
          expect(formatted.data.zodError).toBeNull();
          expect(formatted.data.validationSummary).toBeNull();
          expect("stack" in formatted.data).toBe(false);
          expect(JSON.stringify(formatted)).not.toContain(secretField);
          expect(JSON.stringify(formatted)).not.toContain(secretDetail);
        }),
        { numRuns: PROP_RUNS.fast },
      );

      // Non-production BAD_REQUEST ZodError preserves flattened errors and validationSummary
      const badReqZod = new ZodError([
        { code: "custom", path: ["email"], message: "Invalid email" },
      ]);
      const devFormatted = formatTRPCErrorShape(
        { message: "raw", data: { code: "BAD_REQUEST" } },
        { code: "BAD_REQUEST", cause: badReqZod },
      );
      expect(devFormatted.data.zodError).toEqual(badReqZod.flatten());
      expect(devFormatted.data.validationSummary).toBe(devFormatted.message);

      // Serialization conflict in production still promotes to CONFLICT 409
      const conflict = formatProd(
        {
          code: -32603,
          message: "raw pg serialization",
          data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
        },
        {
          code: "INTERNAL_SERVER_ERROR",
          cause: { driverAdapterError: { originalCode: "40001" } },
        },
      );
      expect(conflict.code).toBe(-32009);
      expect(conflict.data.code).toBe("CONFLICT");
      expect(conflict.data.httpStatus).toBe(409);
    } finally {
      vi.doUnmock("~/env");
      vi.resetModules();
    }
  });

  it("walkErrorChain and PG SQLSTATE predicates handle cycles, diamond DAGs, NaN maxDepth, and hostile shapes", () => {
    fc.assert(
      fc.property(
        adversarialValueArb,
        fc.oneof(
          fc.integer({ min: -2, max: 12 }),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
          fc.constant(undefined),
        ),
        (err, maxDepth) => {
          const code = findDatabaseErrorCode(err, undefined, { maxDepth });
          expect(code === null || (typeof code === "string" && code.length > 0)).toBe(
            true,
          );
          expect(typeof isUniqueConstraintError(err)).toBe("boolean");
          expect(typeof isSerializationError(err)).toBe("boolean");
          expect(typeof isDeadlockError(err)).toBe("boolean");
          expect(typeof isLockNotAvailableError(err)).toBe("boolean");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Regression: diamond DAG where shared node is first reached at maxDepth via `cause`
    // and later reached shallower via `meta` must still discover children within maxDepth!
    const leaf = { originalCode: "23505" };
    const shared = { cause: leaf };
    const diamond = {
      cause: { cause: shared }, // shared at depth 2 -> leaf at depth 3 (cut off)
      meta: shared, // shared at depth 1 -> leaf at depth 2 (within maxDepth=2!)
    };
    expect(findDatabaseErrorCode(diamond, ["23505"], { maxDepth: 2 })).toBe(
      "23505",
    );

    // Visitor is called at most once per unique object even across diamond paths & cycles
    const seen = new Set<object>();
    let duplicateCalls = 0;
    walkErrorChain(
      diamond,
      (node) => {
        if (seen.has(node)) duplicateCalls += 1;
        seen.add(node);
        return false;
      },
      { maxDepth: 2 },
    );
    expect(duplicateCalls).toBe(0);
    expect(seen.has(leaf)).toBe(true);

    // NaN maxDepth falls back to DEFAULT_MAX_DEPTH (10) instead of bypassing depth limit
    let deep: Record<string, unknown> = { code: "40P01" };
    for (let i = 0; i < 15; i += 1) {
      deep = { cause: deep };
    }
    expect(findDatabaseErrorCode(deep, ["40P01"], { maxDepth: Number.NaN })).toBeNull();
  });

  it("all client error normalizers are prototype-key safe, crash-proof, and immune to $-pattern injection", () => {
    const knownCodes: readonly KnownErrorCode[] = [
      "UNAUTHORIZED",
      "FORBIDDEN",
      "NOT_FOUND",
      "CONFLICT",
      "TOO_MANY_REQUESTS",
      "TIMEOUT",
      "PRECONDITION_FAILED",
      "BAD_REQUEST",
      "INTERNAL_SERVER_ERROR",
    ];

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.record({
            name: fc.option(fc.oneof(fc.string({ maxLength: 20 }), prototypeKeyArb), {
              nil: null,
            }),
            message: fc.option(
              fc.oneof(
                fc.string({ maxLength: 60 }),
                prototypeKeyArb,
                fc.constant("Failed to fetch"),
                fc.constant("signal is aborted"),
              ),
              { nil: null },
            ),
            data: fc.option(
              fc.record({
                code: fc.option(
                  fc.oneof(fc.constantFrom(...knownCodes), prototypeKeyArb, fc.string({ maxLength: 20 })),
                  { nil: null },
                ),
              }),
              { nil: null },
            ),
          }),
        ),
        (err) => {
          const key = errorRecoveryKey(err);
          expect(typeof key).toBe("string");
          expect(key.startsWith("errorRecovery.")).toBe(true);
          expect(formatClientError(err, (k) => `[${k}]`)).toBe(
            `[${key}]`,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Transport classifiers & exact-match adapters
    fc.assert(
      fc.property(
        fc.oneof(fc.constant(null), fc.constant(undefined), fc.string({ maxLength: 60 }), prototypeKeyArb),
        (msg) => {
          expect(typeof isTransportNetworkMessage(msg)).toBe("boolean");
          expect(typeof isAbortErrorMessage(msg)).toBe("boolean");
          const s = msg ?? undefined;
          expect(
            localizedStaleRecordError(s, () => "T"),
          ).toBe(s === STALE_RECORD_MESSAGE ? "T" : undefined);
          expect(
            localizedLegacySignupDeclineError(s, () => "T"),
          ).toBe(s === PUBLISHED_SESSION_DECLINE_MESSAGE ? "T" : undefined);
          expect(
            localizedPatrolCorrectionError(s, () => "T"),
          ).toBe(s === PATROL_CHANGED_MESSAGE ? "T" : undefined);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // signup-error-key: prototype keys return null, SIGNUP_RETRY always yields finite positive seconds
    fc.assert(
      fc.property(
        fc.oneof(
          prototypeKeyArb,
          fc.constant("SIGNUP_RETRY"),
          fc.constant("SIGNUP_MAIL_FAILED"),
          fc.constant("INVITATION_INVALID"),
          fc.string({ maxLength: 30 }),
        ),
        fc.oneof(
          fc.constant(undefined),
          fc.constant(null),
          fc.constant(0),
          fc.constant(-10),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
          fc.integer({ min: 1, max: 3600 }),
        ),
        (message, retryAfterSeconds) => {
          const res = resolveSignupErrorKey({
            message,
            data: { retryAfterSeconds },
          });
          if (PROTOTYPE_KEYS.includes(message as (typeof PROTOTYPE_KEYS)[number])) {
            expect(res).toBeNull();
          }
          if (res?.key === "retry") {
            expect(Number.isFinite(res.params.seconds)).toBe(true);
            expect(res.params.seconds).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
    expect(resolveSignupErrorKey(null as unknown as SignupErrorLike)).toBeNull();

    // account-error-message: $-pattern injection immunity + non-English fallback + prototype safety
    fc.assert(
      fc.property(
        fc.constantFrom(...NON_EN_LOCALES),
        fc.constantFrom(...DOLLAR_INJECTION_TOKENS),
        safeIdArb(1, 10),
        (locale, token, label) => {
          const payload = `${label} ${token} end`;
          const missingMsg = `Every student must have every selected subject. Missing assignments: ${payload}`;
          const localizedMissing = localizeAccountError(missingMsg, locale);
          expect(localizedMissing).toContain(payload);
          if (token !== "{missing}") {
            expect(localizedMissing).not.toContain("{missing}");
          }
          expect(isKnownLocalizedAccountError(localizedMissing, locale)).toBe(true);
          expect(
            localizeAccountErrorOrFallback(localizedMissing, locale, "FB"),
          ).toBe(localizedMissing);

          const icuMsg = `Missing: ${label} ${token}. Keep the source argument names, value types and rich-text tags. Correct the translation or clear it to use the default. Reject an older incompatible draft and submit a corrected draft.`;
          const localizedIcu = localizeAccountError(icuMsg, locale);
          expect(localizedIcu).toContain(`${label} ${token}`);
          if (token !== "{names}") {
            expect(localizedIcu).not.toContain("{names}");
          }
          expect(isKnownLocalizedAccountError(localizedIcu, locale)).toBe(true);

          // Prototype keys never return functions or leak English into non-English fallback helpers
          for (const proto of PROTOTYPE_KEYS) {
            expect(typeof localizeAccountError(proto, locale)).toBe("string");
            expect(localizeAccountErrorOrFallback(proto, locale, "FB")).toBe("FB");
            expect(localizeClientError({ message: proto }, locale, "FB")).toBe(
              "FB",
            );
          }
          expect(isEnglishErrorLocale(locale)).toBe(false);
          expect(isEnglishErrorLocale("en-US")).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // home-image-upload-error: never throws and always returns non-empty string
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(Number.NaN),
          fc.constantFrom(200, 400, 403, 408, 413, 415, 500, 503),
          fc.integer({ min: -10, max: 600 }),
        ),
        fc.option(
          fc.oneof(
            fc.string({ maxLength: 60 }),
            fc.constantFrom(
              "file too large (max 5 MB)",
              "Image dimensions exceed maximum allowed (4096x4096).",
              "APNG exceeds maximum allowed frames (120).",
              "Corrupted PNG chunk CRC.",
              "Failed to fetch",
              "empty file",
              "missing file",
            ),
          ),
          { nil: null },
        ),
        fc.oneof(fc.constantFrom(...LOCALES), fc.constant("zh_CN"), fc.constant("bad"), fc.constant("")),
        fc.option(
          fc.oneof(
            prototypeKeyArb,
            fc.constantFrom("TOO_LARGE", "UNSUPPORTED_TYPE", "DIMENSIONS_EXCEEDED", "FRAMES_EXCEEDED", "MALFORMED"),
          ),
          { nil: null },
        ),
        (status, apiError, locale, apiCode) => {
          const out = formatHomeImageUploadError(
            status,
            apiError,
            locale,
            "Fallback error",
            apiCode,
          );
          expect(typeof out).toBe("string");
          expect(out.trim().length).toBeGreaterThan(0);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ===========================================================================
// Cluster 6: Review Vocabulary, Notifications, Requester Labels & ICU Contract
// ===========================================================================

describe("Cluster 6: Review vocabulary, notifications, requester labels & ICU translation contract", () => {
  it("review-vocabulary resists prototype keys and always withholds private identity fields", () => {
    const entityNames = Object.keys(reviewSchema);
    fc.assert(
      fc.property(
        fc.oneof(prototypeKeyArb, fc.constantFrom(...entityNames), fc.string({ maxLength: 20 })),
        fc.oneof(prototypeKeyArb, fc.string({ maxLength: 20 })),
        adversarialPrimitiveArb,
        (entity, field, val) => {
          const resolved = reviewEntity(entity);
          expect(resolved === undefined || typeof resolved === "string").toBe(
            true,
          );
          const ek = auditEntityLabelKey(entity);
          expect(ek === null || typeof ek === "string").toBe(true);
          const fk = auditFieldLabelKey(entity, field);
          expect(fk === null || typeof fk === "string").toBe(true);
          const ev = auditEnumLabelKey(entity, field, val);
          expect(ev === null || typeof ev === "string").toBe(true);
          const ref = auditReferenceEntity(entity, field);
          expect(ref === undefined || typeof ref === "string").toBe(true);

          if (resolved && isPrivateIdentityField(resolved, field)) {
            expect(fk).toBeNull();
            expect(ev).toBeNull();
            expect(ref).toBeUndefined();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("notifications sanitize unlisted PII, tolerate malformed/underscore locales, and enforce lock/category invariants", () => {
    const stubT = ((key: string, values?: Record<string, string | number>) =>
      `${key}:${JSON.stringify(values ?? {})}`) as Parameters<
      typeof formatNotificationEvent
    >[3];

    fc.assert(
      fc.property(
        fc.constantFrom(...notificationEvents),
        fc.constantFrom("en", "zh", "ZH", "zh-CN", "zh_CN", "zh_TW", " zh-Hans ", "", "not_a_locale"),
        isoDateKeyArb,
        ianaTimeZoneArb,
        boundedDateArb,
        fc.oneof(fc.integer({ min: 0, max: 50 }), fc.constant(-0), fc.constant(-1), fc.constant(1.5)),
        (event, locale, schoolDate, timeZone, startsAt, count) => {
          const payload = {
            count,
            startsAt: startsAt.toISOString(),
            timeZone,
            schoolDate,
            isSchoolDay: true,
            timetableWeekday: 3,
            calendarRevision: 2,
            actorName: "Alice",
            announcementTitle: "News",
            announcementAction: "published",
            secretBody: "PRIVATE_PII_NEVER_SERIALIZE",
            email: "private@example.test",
          };
          const sanitized = notificationEvent(event, payload);
          expect("secretBody" in sanitized.context).toBe(false);
          expect("email" in sanitized.context).toBe(false);
          // Idempotency of sanitization
          expect(notificationEvent(event, sanitized.context)).toEqual(sanitized);
          if ("count" in sanitized.context) {
            expect(Object.is(sanitized.context.count, -0)).toBe(false);
          }

          // formatNotificationEvent never throws even on underscore/empty/invalid locales
          const formatted = formatNotificationEvent(event, payload, locale, stubT);
          expect(formatted).not.toBeNull();

          // formatNotificationInApp handles all case/separator zh variants consistently
          const withDetail = notificationInAppEvent(event, payload, {
            en: "EN detail",
            zh: "ZH detail",
          });
          const inApp = formatNotificationInApp(
            event,
            withDetail.context,
            locale,
            stubT,
            { title: "Fallback title", body: "Fallback body" },
          );
          const isZh = locale.trim().toLowerCase().split(/[-_]/)[0] === "zh";
          expect(inApp.body).toBe(isZh ? "ZH detail" : "EN detail");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Calendar events reject invalid weekdays and invalid zones
    for (const calEvent of schoolCalendarNotificationEvents) {
      expect(
        notificationEvent(calEvent, {
          schoolDate: "2026-10-01",
          isSchoolDay: true,
          timetableWeekday: 9,
          calendarRevision: 1,
          timeZone: "UTC",
        }).context,
      ).toEqual({});
    }

    // Locks & category invariants: reminders never lock badge; locks monotonically enable
    fc.assert(
      fc.property(
        fc.constantFrom(...notificationCategories),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (category, badgeLocked, emailLocked, savedBadge, savedEmail) => {
          const locks = { [category]: { badgeLocked, emailLocked } };
          const allLocks = notificationLockCategories(locks);
          const reminderLock = allLocks.find((l) => l.category === "reminders")!;
          expect(reminderLock.badgeLocked).toBe(false);

          const pref = effectiveNotificationPreference(
            {},
            category,
            [{ category, badgeEnabled: savedBadge, emailEnabled: savedEmail }],
            locks,
          );
          if (emailLocked) expect(pref.emailEnabled).toBe(true);
          if (badgeLocked && category !== "reminders") {
            expect(pref.badgeEnabled).toBe(true);
          }
          expect(isNotificationCategory(category)).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    for (const proto of PROTOTYPE_KEYS) {
      expect(isNotificationCategory(proto)).toBe(false);
      expect(notificationCategory(proto)).toBe("program");
      expect(notificationAttendanceStatus(proto, "en")).toBe("—");
      expect(notificationAttendanceStatus(proto, "zh")).toBe("—");
      expect(isCategoryPermittedForUser({ role: proto }, "reviews")).toBe(false);
      expect(isCategoryPermittedForUser({ role: proto }, "management")).toBe(
        false,
      );
    }

    // notification-facts helpers
    fc.assert(
      fc.property(
        fc.option(fc.string({ maxLength: 150 }), { nil: null }),
        fc.array(fc.string({ maxLength: 20 }), { maxLength: 8 }),
        fc.integer({ min: 1, max: 7 }),
        fc.integer({ min: 0, max: 1439 }),
        fc.integer({ min: 0, max: 1439 }),
        fc.constantFrom("en" as const, "zh" as const),
        (rawLabel, list, dayOfWeek, startMin, endMin, loc) => {
          const lbl = notificationLabel(rawLabel);
          expect(lbl.length).toBeGreaterThan(0);
          expect(lbl.length).toBeLessThanOrEqual(80);
          expect(typeof notificationList(list)).toBe("string");
          expect(
            notificationSchedule({ dayOfWeek, startMin, endMin }, loc).length,
          ).toBeGreaterThan(0);
          expect(notificationCard("RED", loc).length).toBeGreaterThan(0);
          expect(notificationCard("YELLOW", loc).length).toBeGreaterThan(0);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("requesterLabels never leaks blank labels, padded IDs, or empty disambiguation parens and is permutation-invariant", () => {
    const reqArb = fc.record({
      requesterId: safeIdArb(1, 12),
      requesterName: fc.oneof(
        fc.constant(""),
        fc.constant("   "),
        fc.constantFrom("Alex", "Sam", "  Alex  "),
        safeIdArb(1, 12),
      ),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(reqArb, {
          minLength: 0,
          maxLength: 10,
          selector: (r) => r.requesterId,
        }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 10,
          maxLength: 10,
        }),
        fc.boolean(),
        (requests, permKeys, blankEmails) => {
          const users = requests.slice(0, Math.ceil(requests.length / 2)).map((r, idx) => ({
            id: r.requesterId,
            name: idx % 2 === 0 ? "Alex" : null,
            username: idx % 3 === 0 ? "   " : `user_${idx}`,
            email: blankEmails ? "   " : idx % 2 === 0 ? `u${idx}@example.test` : null,
          }));

          const out1 = requesterLabels(requests, users);
          const out2 = requesterLabels(permuteWithKeys(requests, permKeys), users);
          expect(out1).toEqual(out2);

          for (const entry of out1) {
            expect(entry.label.trim().length).toBeGreaterThan(0);
            expect(entry.label).not.toContain("()");
            expect(entry.label).not.toMatch(/\(\s+\)/);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Explicit regression counterexamples
    expect(
      requesterLabels([{ requesterId: "u1", requesterName: "   " }], []),
    ).toEqual([{ id: "u1", label: "Former team member" }]);
    expect(
      requesterLabels([{ requesterId: "u1", requesterName: " u1 " }], []),
    ).toEqual([{ id: "u1", label: "Former team member" }]);
    expect(
      requesterLabels(
        [
          { requesterId: "u1", requesterName: "Alex" },
          { requesterId: "u2", requesterName: "Alex" },
        ],
        [
          { id: "u1", name: "Alex", username: "alex1", email: "" },
          { id: "u2", name: "Alex", username: "   ", email: "   " },
        ],
      ),
    ).toEqual([
      { id: "u1", label: "Alex (alex1)" },
      { id: "u2", label: "Alex (former account)" },
    ]);
  });

  it("translationMessageCompatibility is reflexive on valid ICU messages, prototype-key safe, and never throws on malformed syntax", () => {
    const icuArgNameArb = fc.oneof(
      fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9_]{0,10}$/),
      prototypeKeyArb,
    );

    fc.assert(
      fc.property(
        fc.uniqueArray(icuArgNameArb, { minLength: 0, maxLength: 4 }),
        fc.array(fc.integer({ min: 0, max: 100 }), {
          minLength: 4,
          maxLength: 4,
        }),
        (argNames, permKeys) => {
          const source = argNames.map((n) => `{${n}}`).join(" ");
          const reordered = permuteWithKeys(argNames, permKeys)
            .map((n) => `{${n}}`)
            .join(" / ");
          expect(translationMessageCompatibility(source, source)).toEqual({
            compatible: true,
          });
          expect(translationMessageCompatibility(source, reordered)).toEqual({
            compatible: true,
          });
          if (argNames.length > 0) {
            const dropped = argNames
              .slice(1)
              .map((n) => `{${n}}`)
              .join(" ");
            const res = translationMessageCompatibility(source, dropped);
            expect(res.compatible).toBe(false);
            if (!res.compatible && res.reason === "arguments") {
              expect(res.missing).toEqual([argNames[0]]);
              expect(res.unexpected).toEqual([]);
              expect(res.changed).toEqual([]);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Arbitrary malformed strings never throw unhandled exceptions
    fc.assert(
      fc.property(
        fc.string({ maxLength: 40 }),
        fc.string({ maxLength: 40 }),
        (a, b) => {
          const res = translationMessageCompatibility(a, b);
          expect(typeof res.compatible).toBe("boolean");
          if (!res.compatible && res.reason === "arguments") {
            expect(res.missing).toEqual([...res.missing].sort());
            expect(res.unexpected).toEqual([...res.unexpected].sort());
            expect(res.changed).toEqual([...res.changed].sort());
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});
