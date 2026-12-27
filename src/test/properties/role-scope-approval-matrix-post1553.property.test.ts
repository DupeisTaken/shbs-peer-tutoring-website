import { TRPCError } from "@trpc/server";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  academicInput,
  academicSummary,
  currentAcademicInput,
  needsAcademicConfirmationForParticipation,
  normalizeGrade,
  type AcademicRecord,
} from "~/lib/academics";
import {
  accountMembership,
  membershipBadges,
  membershipSchema,
  type AccountMembership,
} from "~/lib/account-membership";
import { hasReadyCredentials } from "~/lib/account-readiness";
import {
  announcementAudienceSchema,
  selectAnnouncementRecipients,
  type AnnouncementCandidate,
} from "~/lib/announcement-recipients";
import { queuedApprovalId } from "~/lib/approval-outcome";
import {
  APPROVAL_OPERATIONS,
  COORDINATOR_DIRECT_OPERATIONS,
  HEAD_APPROVAL_OPERATIONS,
  MESSAGING_ADMIN_OPERATIONS,
  actionKind,
  classifyApproval,
  humanizeOperation,
  type ApprovalAuthority,
} from "~/lib/approval-policy";
import { approvalPresentation } from "~/lib/approval-presentation";
import {
  approvalReview,
  nextRecruitmentApprovalReview,
  scheduledRefreshApprovalReview,
} from "~/lib/approval-review";
import {
  reviewCollection,
  reviewCollectionFieldEqual,
} from "~/lib/approval-review-collections";
import {
  approvalReferences,
  approvalSummary,
  approvalSummaryContexts,
  isReviewReference,
} from "~/lib/approval-summary";
import {
  assignmentIdentity,
  assignmentOperations,
  groupAssignmentTutors,
  isAssignableTutor,
  isAssignmentOperation,
} from "~/lib/assignment-qualification";
import { auditActorLabel, auditActors } from "~/lib/audit-actors";
import { auditChangeSummary } from "~/lib/audit-change-summary";
import {
  auditCapturedReferences,
  auditComparisonIdentity,
  auditDirectField,
} from "~/lib/audit-review-presentation";
import { checkpointEvidenceText } from "~/lib/checkpoint-evidence";
import {
  resolveSignedInCrewView,
  type SignedInCrewApplicationSummary,
  type SignedInCrewInvitationState,
  type SignedInCrewPendingReceipt,
} from "~/lib/crew-signup-state";
import {
  REDS_FOR_REMOVAL,
  YELLOW_PER_RED,
  disciplineStanding,
  planCardAppealDecision,
  standingFromCounts,
  type CardColor,
  type CardLike,
  type CardReviewStatus,
} from "~/lib/discipline";
import { helpAccess, type HelpAccessAccount } from "~/lib/help/access";
import {
  HISTORICAL_BATCH_LIMIT,
  HISTORICAL_CSV_COLUMNS,
  historicalCorrectionCsv,
  isHistoricalTutor,
  legacyAcademicRecordId,
  parseHistoricalCorrectionCsv,
  type HistoricalCorrectionRow,
} from "~/lib/historical-academics";
import {
  isInterviewChairRole,
  isInterviewRejectionProposalChairRole,
} from "~/lib/interview-chair";
import { isOpenInterview, orderInterviews } from "~/lib/interview-order";
import {
  MESSAGE_GROUPS,
  MESSAGE_ROLES,
  defaultMessageGroups,
  isMessageManager,
  isMessageSupervisor,
  messageDestination,
} from "~/lib/messaging";
import type { NameFieldStates } from "~/lib/name-field-policy";
import { portalAccess } from "~/lib/portal-access";
import {
  completeRequiredProfileInput,
  computeMissingProfileFields,
  isProfileCompletionDraftReady,
  isProfileCompletionFieldReady,
  type ProfileCompletionDraft,
} from "~/lib/profile-completion";
import { isLatinPrimaryName, profilePolicySchema } from "~/lib/profile-policy";
import {
  publicSignupView,
  resolvePublicTransitionSchedule,
  type PublicRefreshScheduleState,
  type PublicSignupTransition,
} from "~/lib/public-signup-transition";
import { qualificationSnapshot } from "~/lib/qualification-applications";
import { recordedEvidenceDiff } from "~/lib/recorded-evidence-diff";
import {
  RECOVERY_EVIDENCE,
  recoveryCoveragePrefix,
  recoveryEventPrefix,
  recoveryEvidenceMessage,
} from "~/lib/recovery-evidence";
import { recoveryDraftReference } from "~/lib/recovery-workflow";
import { departureChange } from "~/lib/school-departure";
import {
  schoolHoursPreviewChanged,
  schoolHoursVisibleRows,
} from "~/lib/school-hours-visibility";
import {
  SESSION_FLAG_FILTERS,
  SESSION_FLAG_STATES,
} from "~/lib/session-flag-state";
import {
  resolveLandingHeroCtas,
  resolveSignedInLandingLinks,
  resolveSignedInLink,
  type LandingHeroLabels,
  type SignedInLandingAccount,
  type SignedInLandingLinkLabels,
} from "~/lib/signed-in-landing-links";
import { tutorSubjectRows } from "~/lib/subject-availability";
import {
  SUBJECT_DROP_COOLDOWN_DAYS,
  SUBJECT_DROP_COOLDOWN_MS,
  activeDroppedSubjectIds,
  canReopenSubjectDrop,
  canRequestSubjectDrop,
  computeSubjectDropReopenEligibleAt,
  cooldownLockedDroppedSubjectIds,
  effectiveSignupPriorityAt,
  isActiveSubjectDrop,
  isSubjectDropLockedByCooldown,
  remainingActiveSubjectCount,
  requiresQuarterWithdrawal,
  type SubjectDropReviewLike,
} from "~/lib/subject-drop";
import { translationAccess } from "~/lib/translation-access";
import { isPastTutor, visibleTutors } from "~/lib/tutor-visibility";
import {
  assignedBlocks,
  effectivePreferredMaximum,
  proposedAssignedCount,
  workloadWarning,
  type AssignedBlock,
} from "~/lib/tutor-workload";
import {
  resolveWorkspaceNavigation,
  type WorkspaceArea,
  type WorkspaceNavAccount,
  type WorkspaceNavLabels,
} from "~/lib/workspace-navigation";
import { canRequestProposal } from "~/server/approvals/authority";
import { canonicalJson, fingerprint } from "~/server/approvals/fingerprint";
import { parseProposal } from "~/server/approvals/parse";
import {
  assertLiveSupervisor,
  assertLiveTargetUser,
} from "~/server/messaging/permissions";
import { captureTranslationReviewAuthority } from "~/server/translation-review-authority";
import type { TransactionDb } from "~/server/transactions";
import {
  PROP_RUNS,
  boundedDateArb,
  hexStringArb,
  permuteWithKeys,
  prototypeKeyArb,
  reverseObjectKeys,
  safeIdArb,
  schoolYearArb,
} from "./helpers";
import { z } from "zod";

const ALL_ROLES = [
  "HEAD",
  "ADMIN",
  "COORDINATOR",
  "VIEWER",
  "TUTOR",
  "CREW",
  "STUDENT",
] as const;

const ALL_ROLE_SET = new Set<string>(ALL_ROLES);

const WORKSPACE_AREAS: readonly WorkspaceArea[] = [
  "management",
  "tutor",
  "tutee",
  "crew",
  "translations",
  "home",
  "help",
];

const NAV_LABELS: WorkspaceNavLabels = {
  management: "Management",
  viewer: "Program Overview",
  tutor: "Tutor Workspace",
  tutee: "Tutee Workspace",
  crew: "Patrol",
  translations: "Translations",
  programHome: "Program Home",
  helpCenter: "Help Center",
};

const LANDING_LABELS: SignedInLandingLinkLabels = {
  enterTutor: "Enter Tutor",
  enterTutee: "Enter Tutee",
  enterCrew: "Enter Crew",
  enterAdmin: "Enter Management",
  enterOverview: "Enter Program Overview",
  enterTranslations: "Enter Translations",
};

const HERO_LABELS: LandingHeroLabels = {
  requestTutor: "Request a Tutor",
  becomeTutor: "Become a Tutor",
  becomeCrew: "Join the Crew",
  viewerSignup: "Follow the Program",
  viewerSignupHelp: "Faculty, parents & college staff",
  signIn: "Sign In",
  accountHistory: "Account History",
};

const roleArb = fc.constantFrom(...ALL_ROLES);

const forgedRoleArb: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom(
    "",
    " ",
    "head",
    "admin",
    "coordinator",
    "tutor",
    "student",
    "crew",
    "viewer",
    "SUPERADMIN",
    "OWNER",
    "GUEST",
    "MODERATOR",
    "NONE",
  ),
  prototypeKeyArb,
  fc.string({ maxLength: 20 }).filter((s) => !ALL_ROLE_SET.has(s)),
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

const tutorRecordArb = fc.option(
  fc.record({
    status: fc.constantFrom(
      "ACTIVE",
      "PENDING",
      "OPTED_OUT",
      "GRADUATED",
      "TRANSFERRED",
      "ARCHIVED",
    ),
  }),
  { nil: null },
);

const crewStatusArb = fc.option(
  fc.constantFrom("ACTIVE", "OPTED_OUT", "INACTIVE", "PENDING"),
  { nil: null },
);

const fullMatrixAccountArb = fc.record({
  role: roleArb,
  emailVerifiedAt: fc.option(boundedDateArb, { nil: null }),
  mustChangePassword: fc.boolean(),
  suspendedAt: fc.option(boundedDateArb, { nil: null }),
  mergedIntoId: fc.option(safeIdArb(2, 12), { nil: null }),
  recoveryVoidedAt: fc.option(boundedDateArb, { nil: null }),
  historyAccessRevision: fc.integer({ min: 0, max: 3 }),
  studentId: fc.option(safeIdArb(2, 12), { nil: null }),
  tuteeMember: fc.boolean(),
  crewStatus: crewStatusArb,
  tutorId: fc.option(safeIdArb(2, 12), { nil: null }),
  tutorAccessRevoked: fc.boolean(),
  canTranslate: fc.boolean(),
  schoolDeparture: departureArb,
  tutor: tutorRecordArb,
});

const APPROVAL_OP_KEYS = Object.keys(APPROVAL_OPERATIONS);
const approvalOpArb = fc.constantFrom(...APPROVAL_OP_KEYS);

// ============================================================================
// Cluster 1: Exhaustive 7-Role × Lifecycle-Flag × Capability Access Matrix
// ============================================================================
describe("Cluster 1: Exhaustive 7-role × lifecycle-flag × capability cross-module access matrix", () => {
  it("fails closed across portalAccess, translationAccess, navigation, landing links, helpAccess, and isAssignableTutor on suspended/merged/recoveryVoided or forged roles", () => {
    const blockedFlagArb = fc.constantFrom(
      "suspendedAt" as const,
      "mergedIntoId" as const,
      "recoveryVoidedAt" as const,
    );

    fc.assert(
      fc.property(
        fullMatrixAccountArb,
        blockedFlagArb,
        fc.boolean(),
        fc.option(fc.constantFrom(...WORKSPACE_AREAS), { nil: null }),
        boundedDateArb,
        safeIdArb(2, 12),
        (base, flag, crewEnabled, currentArea, blockDate, survivorId) => {
          const blocked: HelpAccessAccount &
            WorkspaceNavAccount &
            SignedInLandingAccount = {
            ...base,
            emailVerifiedAt: blockDate,
            mustChangePassword: false,
            suspendedAt: flag === "suspendedAt" ? blockDate : base.suspendedAt,
            mergedIntoId:
              flag === "mergedIntoId" ? survivorId : base.mergedIntoId,
            recoveryVoidedAt:
              flag === "recoveryVoidedAt" ? blockDate : base.recoveryVoidedAt,
          };

          const portal = portalAccess(blocked);
          const trans = translationAccess(blocked);
          const nav = resolveWorkspaceNavigation({
            account: blocked,
            crewEnabled,
            currentArea,
            labels: NAV_LABELS,
          });
          const landing = resolveSignedInLandingLinks({
            account: blocked,
            crewEnabled,
            labels: LANDING_LABELS,
          });
          const help = helpAccess(
            blocked,
            crewEnabled,
            blocked.historyAccessRevision,
          );

          expect(portal.canReadManagement).toBe(false);
          expect(portal.canParticipate).toBe(false);
          expect(trans).toEqual({
            edit: false,
            publish: false,
            request: false,
            enter: false,
          });
          expect(nav.items).toEqual([]);
          expect(landing).toEqual({ byPath: {} });
          expect(help.authenticated).toBe(false);
          expect(help.canDownload).toBe(false);
          if (blocked.mergedIntoId || blocked.recoveryVoidedAt) {
            expect(help.audiences).toEqual(["public"]);
          } else {
            expect(help.audiences).toEqual(["public", "account"]);
          }
          expect(
            isAssignableTutor({
              status: "ACTIVE",
              user: {
                role: blocked.role,
                tutorAccessRevoked: false,
                suspendedAt: blocked.suspendedAt,
                mergedIntoId: blocked.mergedIntoId,
                recoveryVoidedAt: blocked.recoveryVoidedAt,
                schoolDeparture: null,
              },
            }),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Forged / unknown / empty / case-mismatched / prototype-key roles fail closed everywhere
    fc.assert(
      fc.property(
        forgedRoleArb,
        fullMatrixAccountArb,
        fc.boolean(),
        boundedDateArb,
        (forgedRole, base, crewEnabled, verifiedAt) => {
          const forged: HelpAccessAccount &
            WorkspaceNavAccount &
            SignedInLandingAccount = {
            ...base,
            role: forgedRole,
            emailVerifiedAt: verifiedAt,
            mustChangePassword: false,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            canTranslate: true,
            tuteeMember: true,
            crewStatus: "ACTIVE",
            tutorId: "tutor-1",
            tutorAccessRevoked: false,
            tutor: { status: "ACTIVE" },
          };

          const portal = portalAccess(forged);
          expect(portal.canReadManagement).toBe(false);
          expect(portal.canParticipate).toBe(false);
          expect(portal.managementReadOnly).toBe(true);
          expect(portal.maskManagementData).toBe(true);

          expect(translationAccess(forged)).toEqual({
            edit: false,
            publish: false,
            request: false,
            enter: false,
          });

          const nav = resolveWorkspaceNavigation({
            account: forged,
            crewEnabled,
            currentArea: null,
            labels: NAV_LABELS,
          });
          expect(nav.items).toEqual([]);

          const landing = resolveSignedInLandingLinks({
            account: forged,
            crewEnabled,
            labels: LANDING_LABELS,
          });
          expect(landing).toEqual({ byPath: {} });

          const help = helpAccess(
            forged,
            crewEnabled,
            forged.historyAccessRevision,
          );
          expect(help.canDownload).toBe(false);
          expect(help.audiences).toEqual(["public", "account"]);
          expect(help.downloadableAudiences).toEqual(["public", "account"]);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces strict cross-module parity for Crew, Translations, Management, and VIEWER isolation across all 7 active roles", () => {
    fc.assert(
      fc.property(
        fullMatrixAccountArb,
        fc.boolean(),
        fc.boolean(),
        boundedDateArb,
        (base, crewEnabled, viewerSignupEnabled, verifiedAt) => {
          const active: HelpAccessAccount &
            WorkspaceNavAccount &
            SignedInLandingAccount = {
            ...base,
            emailVerifiedAt: verifiedAt,
            mustChangePassword: false,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
          };

          const portal = portalAccess(active);
          const trans = translationAccess(active);
          const nav = resolveWorkspaceNavigation({
            account: active,
            crewEnabled,
            currentArea: null,
            labels: NAV_LABELS,
          });
          const landing = resolveSignedInLandingLinks({
            account: active,
            crewEnabled,
            labels: LANDING_LABELS,
          });
          const help = helpAccess(
            active,
            crewEnabled,
            active.historyAccessRevision,
          );
          const hero = resolveLandingHeroCtas({
            signedInLinks: landing,
            crewEnabled,
            viewerSignupEnabled,
            labels: HERO_LABELS,
          });

          // 1. Crew 3-way parity: workspace nav === landing link === help audience
          const navHasCrew = nav.items.some((item) => item.id === "crew");
          const landingHasCrew = landing.byPath["/crew"] !== undefined;
          const helpHasCrew = help.audiences.includes("crew");
          expect(navHasCrew).toBe(landingHasCrew);
          expect(helpHasCrew).toBe(navHasCrew);

          // 2. Translations 3-way parity: translationAccess.enter === workspace nav === help audience
          const navHasTrans = nav.items.some(
            (item) => item.id === "translations",
          );
          const helpHasTrans = help.audiences.includes("translator");
          expect(navHasTrans).toBe(trans.enter);
          expect(helpHasTrans).toBe(trans.enter);
          expect(landing.translations !== undefined).toBe(trans.edit);

          // 3. Management read 3-way parity: portalAccess.canReadManagement === nav === landing === help observer
          const navHasMgmt = nav.items.some((item) => item.id === "management");
          const landingHasMgmt = landing.byPath["/viewer"] !== undefined;
          const helpHasObserver = help.audiences.includes("observer");
          expect(navHasMgmt).toBe(portal.canReadManagement);
          expect(landingHasMgmt).toBe(portal.canReadManagement);
          expect(helpHasObserver).toBe(portal.canReadManagement);

          // 4. VIEWER strict isolation across all surfaces (even with dirty synthetic capability fields)
          if (active.role === "VIEWER") {
            expect(portal.canReadManagement).toBe(true);
            expect(portal.managementReadOnly).toBe(true);
            expect(portal.maskManagementData).toBe(true);
            expect(portal.canParticipate).toBe(false);
            expect(trans).toEqual({
              edit: false,
              publish: false,
              request: false,
              enter: false,
            });
            expect(help.audiences).toEqual(["public", "account", "observer"]);
            expect(help.downloadableAudiences).toEqual([
              "public",
              "account",
              "observer",
            ]);
            expect(help.canDownload).toBe(false);
            expect(nav.items.some((i) => i.id === "tutee")).toBe(false);
            expect(nav.items.some((i) => i.id === "crew")).toBe(false);
            expect(nav.items.some((i) => i.id === "translations")).toBe(false);
            expect(landing.byPath["/tutee"]).toBeUndefined();
            expect(landing.byPath["/crew"]).toBeUndefined();
            expect(landing.translations).toBeUndefined();
            expect(
              isAssignableTutor({
                status: "ACTIVE",
                user: { role: "VIEWER", tutorAccessRevoked: false },
              }),
            ).toBe(false);
          }

          // 5. Hero CTAs never contain guest /signin or /viewer, never leak /crew or /patrol when disabled, and stay deduplicated
          const heroHrefs = [
            hero.primary.href,
            ...hero.secondary.map((item) => item.href),
          ];
          expect(hero.isSignedIn).toBe(true);
          expect(hero.signInAction).toBeNull();
          expect(hero.viewerAction).toBeNull();
          expect(new Set(heroHrefs).size).toBe(heroHrefs.length);
          expect(heroHrefs).not.toContain("/signin");
          expect(heroHrefs).not.toContain("/viewer");
          if (!crewEnabled) {
            expect(heroHrefs).not.toContain("/crew");
            expect(heroHrefs).not.toContain("/patrol");
          }

          // 6. Control chars, protocol-relative, and external URLs always rejected by resolveSignedInLink
          expect(resolveSignedInLink("//example.com/admin", landing)).toBeNull();
          expect(resolveSignedInLink("/\\example.com", landing)).toBeNull();
          expect(resolveSignedInLink("/signin\u0000", landing)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces accountMembership, membershipBadges, membershipSchema, hasReadyCredentials, tutor visibility, school hours visibility, and departure schema invariants", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<AccountMembership["rank"]>(
          "NONE",
          "COORDINATOR",
          "ADMIN",
          "HEAD",
        ),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (rank, viewer, tutor, tutee, translator, crew) => {
          const value: AccountMembership = {
            rank,
            viewer,
            tutor,
            tutee,
            translator,
            crew,
          };
          const parsed = membershipSchema.safeParse(value);
          const hasOther =
            rank !== "NONE" || tutor || tutee || translator || crew;
          expect(parsed.success).toBe(!(viewer && hasOther));

          const badges = membershipBadges(value);
          // Tutor suppresses duplicate STUDENT badge; no duplicate badges ever emitted
          expect(new Set(badges).size).toBe(badges.length);
          if (tutor) {
            expect(badges).toContain("TUTOR");
            expect(badges).not.toContain("STUDENT");
          } else {
            expect(badges.includes("STUDENT")).toBe(tutee);
          }
          expect(badges.includes("TRANSLATOR")).toBe(translator);
          expect(badges.includes("CREW")).toBe(crew);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // accountMembership & hasReadyCredentials
    fc.assert(
      fc.property(
        fc.option(roleArb, { nil: null }),
        fc.option(safeIdArb(1, 10), { nil: null }),
        fc.option(
          fc.constantFrom("ACTIVE", "ARCHIVED", "GRADUATED", "OPTED_OUT"),
          { nil: null },
        ),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        crewStatusArb,
        fc.option(fc.constant("hash"), { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        fc.boolean(),
        (
          role,
          tutorId,
          tutorStatus,
          tuteeMember,
          tutorAccessRevoked,
          canTranslate,
          crewStatus,
          passwordHash,
          emailVerifiedAt,
          mustChangePassword,
        ) => {
          const m = accountMembership({
            role,
            tutorId,
            tutorStatus,
            tuteeMember,
            tutorAccessRevoked,
            canTranslate,
            crewStatus,
          });
          expect(m.viewer).toBe(role === "VIEWER");
          expect(m.rank).toBe(
            role === "HEAD" || role === "ADMIN" || role === "COORDINATOR"
              ? role
              : "NONE",
          );
          expect(m.tutor).toBe(
            Boolean(tutorId) &&
              !tutorAccessRevoked &&
              tutorStatus !== "ARCHIVED",
          );
          expect(m.crew).toBe(crewStatus !== null);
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

    // tutor-visibility, school-hours-visibility, departureChange schema
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: safeIdArb(1, 8),
            status: fc.constantFrom(
              "ACTIVE",
              "PENDING",
              "OPTED_OUT",
              "ARCHIVED",
              "GRADUATED",
              "TRANSFERRED",
            ),
          }),
          { maxLength: 12 },
        ),
        fc.boolean(),
        fc.array(safeIdArb(1, 8), { maxLength: 5 }),
        fc.integer({ min: 0, max: 5 }),
        fc.array(fc.record({ id: safeIdArb(1, 6), unchanged: fc.boolean() }), {
          maxLength: 10,
        }),
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 5 }),
        fc.option(safeIdArb(1, 8), { nil: null }),
        (
          tutors,
          showPast,
          retainedIds,
          revision,
          rows,
          cfgVer,
          baseVer,
          headId,
        ) => {
          const snapshot = [...tutors];
          const vis = visibleTutors(tutors, showPast, retainedIds);
          expect(tutors).toEqual(snapshot);
          const retainedSet = new Set(retainedIds);
          for (const t of vis) {
            expect(
              showPast || !isPastTutor(t.status) || retainedSet.has(t.id),
            ).toBe(true);
          }
          for (const t of tutors) {
            if (retainedSet.has(t.id) || !isPastTutor(t.status) || showPast) {
              expect(vis.some((v) => v.id === t.id)).toBe(true);
            }
          }

          const visibleRows = schoolHoursVisibleRows({ revision, rows });
          if (revision > 1) {
            expect(visibleRows).toEqual(rows);
            expect(visibleRows).not.toBe(rows);
          } else {
            expect(visibleRows).toEqual(rows.filter((r) => !r.unchanged));
          }

          expect(
            schoolHoursPreviewChanged(
              {
                configVersion: cfgVer,
                baselineVersion: baseVer,
                expectedHeadId: headId,
              },
              {
                config: { version: cfgVer, baselineVersion: baseVer },
                headReportId: headId,
              },
              { baselineVersion: baseVer, headReportId: headId },
            ),
          ).toBe(false);
          expect(
            schoolHoursPreviewChanged(
              {
                configVersion: cfgVer,
                baselineVersion: baseVer,
                expectedHeadId: headId,
              },
              {
                config: { version: cfgVer + 1, baselineVersion: baseVer },
                headReportId: headId,
              },
            ),
          ).toBe(true);
          expect(
            schoolHoursPreviewChanged(
              {
                configVersion: cfgVer,
                baselineVersion: baseVer,
                expectedHeadId: headId,
              },
              {
                config: { version: cfgVer, baselineVersion: baseVer },
                headReportId: headId === null ? "other" : null,
              },
            ),
          ).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // departureChange rejects blank explanations and negative revisions
    expect(
      departureChange.safeParse({
        userId: "u1",
        action: "GRADUATED",
        expectedRevision: 0,
        explanation: "   ",
      }).success,
    ).toBe(false);
    expect(
      departureChange.safeParse({
        userId: "u1",
        action: "GRADUATED",
        expectedRevision: -1,
        explanation: "Confirmed",
      }).success,
    ).toBe(false);
  });
});

// ============================================================================
// Cluster 2: Approval Policy, Authority Fences, Prototype Safety & Evidence
// ============================================================================
describe("Cluster 2: Approval policy matrix, authority fences, prototype safety & Date evidence fidelity", () => {
  it("enforces role-hierarchy monotonicity, Head fences, registration-code fences, and unknown/forged operation rejection across all APPROVAL_OPERATIONS", () => {
    // Structural registry invariants
    for (const op of COORDINATOR_DIRECT_OPERATIONS) {
      expect(Object.hasOwn(APPROVAL_OPERATIONS, op)).toBe(false);
      expect(classifyApproval(op)).toBeNull();
    }
    for (const op of HEAD_APPROVAL_OPERATIONS) {
      expect(Object.hasOwn(APPROVAL_OPERATIONS, op)).toBe(true);
    }
    for (const op of MESSAGING_ADMIN_OPERATIONS) {
      if (Object.hasOwn(APPROVAL_OPERATIONS, op)) {
        const auth = classifyApproval(op);
        expect(auth?.requesterRoles).toEqual(["ADMIN", "HEAD"]);
      }
    }

    const contextArb = fc.record({
      currentTutorStatus: fc.option(
        fc.constantFrom("ACTIVE", "INACTIVE", "ARCHIVED"),
        { nil: undefined },
      ),
      currentCardReviewStatus: fc.option(
        fc.constantFrom("PENDING", "VALID", "INVALID"),
        { nil: undefined },
      ),
      currentTuteeStatus: fc.option(
        fc.constantFrom("PENDING", "ACTIVE", "INACTIVE"),
        { nil: undefined },
      ),
      currentNewsStatus: fc.option(
        fc.constantFrom("DRAFT", "PUBLISHED", "ARCHIVED"),
        { nil: undefined },
      ),
      currentAnnouncementActive: fc.option(fc.boolean(), { nil: undefined }),
      interviewCompleted: fc.option(fc.boolean(), { nil: undefined }),
      changesRecordedMeetingAttendance: fc.option(fc.boolean(), {
        nil: undefined,
      }),
      meetingHasAttendance: fc.option(fc.boolean(), { nil: undefined }),
      changesRecordedSlotAttendance: fc.option(fc.boolean(), {
        nil: undefined,
      }),
      currentRegistrationKind: fc.option(
        fc.constantFrom("TUTOR", "CREW", "COORDINATOR", "ADMIN", "HEAD"),
        { nil: undefined },
      ),
      currentAccountRole: fc.option(roleArb, { nil: undefined }),
      restoresArchivedRecord: fc.option(fc.boolean(), { nil: undefined }),
      discretionarySignupChange: fc.option(fc.boolean(), { nil: undefined }),
      checkpointRequiresHead: fc.option(fc.boolean(), { nil: undefined }),
    });

    const inputArb = fc.record({
      accept: fc.option(fc.oneof(fc.boolean(), fc.constant("false")), {
        nil: undefined,
      }),
      hide: fc.option(fc.boolean(), { nil: undefined }),
      restricted: fc.option(fc.boolean(), { nil: undefined }),
      action: fc.option(fc.constantFrom("APPROVE", "DENY"), {
        nil: undefined,
      }),
      overturn: fc.option(fc.boolean(), { nil: undefined }),
      status: fc.option(
        fc.constantFrom("ACTIVE", "PENDING", "INACTIVE", "ARCHIVED"),
        { nil: undefined },
      ),
      active: fc.option(fc.boolean(), { nil: undefined }),
      qualified: fc.option(fc.boolean(), { nil: undefined }),
      kind: fc.option(
        fc.constantFrom("TUTOR", "CREW", "COORDINATOR", "ADMIN", "HEAD"),
        { nil: undefined },
      ),
      membership: fc.option(
        fc.record({
          rank: fc.constantFrom("NONE", "COORDINATOR", "ADMIN", "HEAD"),
        }),
        { nil: undefined },
      ),
    });

    fc.assert(
      fc.property(approvalOpArb, inputArb, contextArb, (op, input, ctx) => {
        const auth = classifyApproval(op, input, ctx);
        expect(auth).not.toBeNull();
        if (!auth) return;

        // HEAD always has direct, request, and review authority
        expect(auth.directRoles).toContain("HEAD");
        expect(auth.requesterRoles).toContain("HEAD");
        expect(auth.reviewerRoles).toContain("HEAD");

        // directRoles ⊆ reviewerRoles ⊆ requesterRoles
        for (const r of auth.directRoles) {
          expect(auth.reviewerRoles).toContain(r);
        }
        for (const r of auth.reviewerRoles) {
          expect(auth.requesterRoles).toContain(r);
        }

        // Non-management roles NEVER have direct or review authority
        for (const nonMgmt of ["VIEWER", "CREW", "TUTOR", "STUDENT"]) {
          expect(auth.directRoles).not.toContain(nonMgmt);
          expect(auth.reviewerRoles).not.toContain(nonMgmt);
        }
        // VIEWER, CREW, STUDENT never appear in requesterRoles
        for (const role of ["VIEWER", "CREW", "STUDENT"]) {
          expect(auth.requesterRoles).not.toContain(role);
        }
        // TUTOR only ever appears in requesterRoles for tutor.decideInterview with strict accept === false
        if (auth.requesterRoles.includes("TUTOR")) {
          expect(op).toBe("tutor.decideInterview");
          expect(input.accept).toBe(false);
        }

        // Admin/Head-only fences (messaging.*, admin.setUserRole) never widen to COORDINATOR
        // even when escalation context flags (discretionarySignupChange, restoresArchivedRecord) are set.
        if (op.startsWith("messaging.") || op === "admin.setUserRole") {
          expect(auth.requesterRoles).not.toContain("COORDINATOR");
        }

        // Registration code management kinds (ADMIN, COORDINATOR, HEAD) never admit COORDINATOR
        if (
          op === "admin.issueRegistrationCode" &&
          ["ADMIN", "COORDINATOR", "HEAD"].includes(String(input.kind))
        ) {
          expect(auth.requesterRoles).not.toContain("COORDINATOR");
        }
        if (
          op === "admin.revokeRegistrationCode" &&
          ["ADMIN", "COORDINATOR", "HEAD"].includes(
            ctx.currentRegistrationKind ?? "",
          )
        ) {
          expect(auth.requesterRoles).not.toContain("COORDINATOR");
        }

        // admin.setMemberships touching or granting any management rank never admits COORDINATOR
        if (
          op === "admin.setMemberships" &&
          ((input.membership &&
            ["ADMIN", "COORDINATOR", "HEAD"].includes(input.membership.rank)) ||
            ["ADMIN", "COORDINATOR", "HEAD"].includes(
              ctx.currentAccountRole ?? "",
            ))
        ) {
          expect(auth.requesterRoles).not.toContain("COORDINATOR");
        }

        // Head-only checkpoint restoration never admits ADMIN directly or as reviewer, nor COORDINATOR as requester
        if (op === "recovery.restoreCheckpoint" && ctx.checkpointRequiresHead) {
          expect(auth.directRoles).toEqual(["HEAD"]);
          expect(auth.reviewerRoles).toEqual(["HEAD"]);
          expect(auth.requesterRoles).toEqual(["ADMIN", "HEAD"]);
        }

        // humanizeOperation and actionKind stay well-formed
        expect(humanizeOperation(op).length).toBeGreaterThan(0);
        expect(["ACTION", "DECISION"]).toContain(actionKind(op));
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Unknown and prototype-key operations always classify as null
    fc.assert(
      fc.property(
        fc.oneof(
          prototypeKeyArb,
          fc.constantFrom(
            "monthlyHours.save",
            "monthlyHours.generate",
            "monthlyHours.retry",
            "admin.unknownOp",
            "",
          ),
          safeIdArb(1, 20).filter((s) => !Object.hasOwn(APPROVAL_OPERATIONS, s)),
        ),
        (unknownOp) => {
          expect(classifyApproval(unknownOp)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("canRequestProposal enforces positive role allowlists, rejects forged roles and empty actor IDs, and preserves self-service fences", () => {
    const strictAuth: ApprovalAuthority = {
      category: "ACCOUNT_ACCESS",
      directRoles: ["ADMIN", "HEAD"],
      requesterRoles: ["ADMIN", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    };

    fc.assert(
      fc.property(
        forgedRoleArb,
        safeIdArb(1, 14),
        fc.constantFrom("GRADUATED", "TRANSFERRED", "RETURN", "REVOKE", "RESTORE"),
        fc.boolean(),
        (forgedRole, userId, action, selfService) => {
          expect(
            canRequestProposal(
              strictAuth,
              forgedRole,
              userId,
              "departure.setState",
              { userId, action },
              selfService,
            ),
          ).toBe(false);

          expect(
            canRequestProposal(
              strictAuth,
              forgedRole,
              userId,
              "admin.setMemberships",
              { userId, membership: { rank: "NONE" } },
              selfService,
            ),
          ).toBe(false);

          // Empty userId never matches empty input.userId for any role
          for (const role of ALL_ROLES) {
            expect(
              canRequestProposal(
                strictAuth,
                role,
                "",
                "departure.setState",
                { userId: "", action: "GRADUATED" },
                true,
              ),
            ).toBe(role === "ADMIN" || role === "HEAD");
            expect(
              canRequestProposal(
                strictAuth,
                role,
                "",
                "admin.setMemberships",
                { userId: "", membership: { rank: "NONE" } },
                true,
              ),
            ).toBe(role === "ADMIN" || role === "HEAD");
            expect(
              canRequestProposal(
                classifyApproval("admin.setUserCanTutor")!,
                "COORDINATOR",
                "",
                "admin.setUserCanTutor",
                { userId: "" },
              ),
            ).toBe(false);
          }

          // Array or primitive payloads never throw and fail closed for non-authorized roles
          expect(
            canRequestProposal(
              strictAuth,
              "STUDENT",
              userId,
              "admin.setMemberships",
              [userId],
              true,
            ),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Exhaustive 7-role × APPROVAL_OPERATIONS canRequestProposal parity
    fc.assert(
      fc.property(
        approvalOpArb,
        roleArb,
        safeIdArb(1, 10),
        safeIdArb(1, 10),
        fc.boolean(),
        (op, role, actorId, targetRaw, selfService) => {
          const auth = classifyApproval(op);
          expect(auth).not.toBeNull();
          if (!auth) return;
          const otherId = targetRaw === actorId ? `${targetRaw}_other` : targetRaw;
          const allowedOther = canRequestProposal(
            auth,
            role,
            actorId,
            op,
            { userId: otherId, membership: { rank: "NONE" }, action: "GRADUATED" },
            selfService,
          );
          if (op === "admin.setUserCanTutor" && role === "COORDINATOR") {
            expect(allowedOther).toBe(false);
          } else {
            expect(allowedOther).toBe(auth.requesterRoles.includes(role));
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("parseProposal fails closed on retired monthlyHours.* and unknown/prototype operations; messaging & translation authority helpers enforce live actor/target gates", async () => {
    for (const retired of [
      "monthlyHours.save",
      "monthlyHours.generate",
      "monthlyHours.retry",
    ]) {
      await expect(parseProposal(retired, {})).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
    }

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          prototypeKeyArb,
          safeIdArb(1, 16).filter(
            (op) =>
              !Object.hasOwn(APPROVAL_OPERATIONS, op) &&
              !op.startsWith("monthlyHours."),
          ),
        ),
        async (unknownOp) => {
          await expect(parseProposal(unknownOp, {})).rejects.toMatchObject({
            code: "FORBIDDEN",
          });
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // assertLiveSupervisor & assertLiveTargetUser fail closed for non-admin/suspended/merged/voided actors & targets
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(roleArb, forgedRoleArb),
        safeIdArb(1, 10),
        fc.option(boundedDateArb, { nil: null }),
        fc.option(safeIdArb(1, 10), { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        async (role, id, suspendedAt, mergedIntoId, recoveryVoidedAt) => {
          const tx = {
            user: {
              findUnique: async () => ({
                id,
                name: "Actor",
                username: "actor",
                role,
                suspendedAt,
                mergedIntoId,
                recoveryVoidedAt,
              }),
            },
          } as unknown as TransactionDb;

          const supervisorOk =
            (role === "HEAD" || role === "ADMIN") &&
            !suspendedAt &&
            !mergedIntoId &&
            !recoveryVoidedAt;
          if (supervisorOk) {
            await expect(assertLiveSupervisor(tx, id)).resolves.toMatchObject({
              role,
            });
          } else {
            await expect(assertLiveSupervisor(tx, id)).rejects.toBeInstanceOf(
              TRPCError,
            );
            await expect(assertLiveSupervisor(tx, id)).rejects.toMatchObject({
              code: "FORBIDDEN",
            });
          }

          const targetRetired = Boolean(mergedIntoId ?? recoveryVoidedAt);
          if (targetRetired) {
            await expect(assertLiveTargetUser(tx, id)).rejects.toMatchObject({
              code: "CONFLICT",
            });
          } else {
            await expect(assertLiveTargetUser(tx, id)).resolves.toMatchObject({
              id,
              role,
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // captureTranslationReviewAuthority preserves exact session generations
    fc.assert(
      fc.property(
        safeIdArb(1, 12),
        fc.option(fc.integer({ min: 0, max: 10 }), { nil: undefined }),
        fc.option(fc.integer({ min: 0, max: 10 }), { nil: undefined }),
        (id, sessionVersion, historyAccessRevision) => {
          const captured = captureTranslationReviewAuthority({
            user: { id },
            role: "ADMIN",
            tutorId: null,
            sessionVersion,
            historyAccessRevision,
            expires: "2099-01-01T00:00:00.000Z",
          });
          expect(captured).toEqual({
            actorId: id,
            sessionVersion,
            historyAccessRevision,
          });
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("defends approvalSummary, approvalReview, approvalPresentation, approvalReferences, and checkpointEvidenceText against prototype-key crashes and function leaks", () => {
    fc.assert(
      fc.property(
        prototypeKeyArb,
        safeIdArb(1, 10),
        fc.constantFrom("en", "zh", "zh-CN", "ZH-TW"),
        (protoKey, id, locale) => {
          // approvalReview never crashes or resolves prototype methods as primary table
          const review = approvalReview(protoKey, { id }, { [protoKey]: { id } });
          expect(review.kind).toBe("action");
          expect(review.hasRemovalSnapshot).toBe(false);

          // approvalReferences never crashes on prototype keys as operation, target key, lookup key, or ownerEntity
          const refFor = approvalReferences(
            protoKey,
            { id, locale: protoKey },
            { [protoKey]: [{ id, name: "Synthetic" }] },
          );
          expect(refFor(protoKey, id)).toBeNull();
          expect(refFor(protoKey, id, protoKey)).toBeNull();
          expect(isReviewReference({ kind: "reviewReference", entity: "User", id, state: "recorded", facts: [] })).toBe(false);

          // approvalSummary never throws TypeError: contexts is not iterable
          const summary = approvalSummary({
            operation: protoKey,
            payload: { id },
            facts: [],
            changes: [],
            unchanged: [],
            referenceFor: refFor,
          });
          expect(summary.known).toBe(false);
          expect(summary.noChange).toBe(false);

          // approvalPresentation never crashes on prototype operation or __proto__ signup form
          const pres = approvalPresentation(protoKey, { id }, { [protoKey]: { id } });
          expect(pres.summary.known).toBe(false);

          const signupPres = approvalPresentation(
            "program.setSignupField",
            { form: protoKey, field: "toString", state: "hidden" },
            { programSettings: { signupFields: {} } },
          );
          const stateChange = signupPres.changes.find((c) => c.key === "state");
          expect(stateChange?.hasBefore).toBe(false);
          expect(stateChange?.before).toBeUndefined();

          // checkpointEvidenceText ALWAYS returns a string (never Object.prototype[key] functions)
          const direct = checkpointEvidenceText(protoKey, locale);
          expect(typeof direct).toBe("string");
          expect(direct).toBe(protoKey);

          const cardReview = checkpointEvidenceText(
            `Record a new ${protoKey.toLowerCase()} review of this card.`,
            locale,
          );
          expect(typeof cardReview).toBe("string");
          expect(cardReview).not.toContain("native code");
          expect(cardReview).not.toContain("function ");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Every APPROVAL_OPERATIONS entry has an explicit own summary context
    for (const op of APPROVAL_OP_KEYS) {
      expect(Object.hasOwn(approvalSummaryContexts, op)).toBe(true);
    }
  });

  it("preserves Date instant fidelity across recordedEvidenceDiff, reviewCollectionFieldEqual, auditChangeSummary, canonicalJson, and fingerprint", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        boundedDateArb,
        safeIdArb(1, 10),
        (d1, d2, id) => {
          const sameInstant = d1.getTime() === d2.getTime();

          // recordedEvidenceDiff distinguishes distinct Dates and Date vs {}
          expect(recordedEvidenceDiff(d1, new Date(d1.getTime())).size).toBe(0);
          expect(recordedEvidenceDiff(d1, d2).size > 0).toBe(!sameInstant);
          expect(recordedEvidenceDiff(d1, {}).size).toBe(1);
          expect(recordedEvidenceDiff({}, d1).size).toBe(1);

          // reviewCollection & reviewCollectionFieldEqual catch Date changes even when dateFields is empty
          expect(
            reviewCollectionFieldEqual(d1, d2, "updatedAt", []),
          ).toBe(sameInstant);
          const col = reviewCollection(
            [{ id, at: d1 }],
            [{ id, at: d2 }],
            "id",
          );
          expect(col?.rows[0]?.state).toBe(
            sameInstant ? "unchanged" : "changed",
          );

          // auditChangeSummary retains Date objects instead of collapsing them into {}
          const summary = auditChangeSummary({
            before: { id, at: d1 },
            after: { id, at: d2 },
          });
          expect(summary?.counts.changed).toBe(sameInstant ? 0 : 1);
          if (!sameInstant) {
            expect(summary?.comparisons[0]?.fields[0]?.before.value).toBeInstanceOf(Date);
            expect(summary?.comparisons[0]?.fields[0]?.after.value).toBeInstanceOf(Date);
          }

          // canonicalJson & fingerprint distinguish different Dates inside modern authorityContext envelopes
          const modern1 = { authorityContext: { version: 1, at: d1 }, x: 1, a: 2 };
          const modern1Reordered = { a: 2, x: 1, authorityContext: { at: new Date(d1.getTime()), version: 1 } };
          const modern2 = { authorityContext: { version: 1, at: d2 }, x: 1, a: 2 };
          expect(canonicalJson(d1)).toBe(d1);
          expect(fingerprint(modern1)).toBe(fingerprint(modern1Reordered));
          expect(fingerprint(modern1) === fingerprint(modern2)).toBe(sameInstant);

          // Invalid Date in approvalReview never throws RangeError
          expect(() =>
            approvalReview(
              "program.setPeriodEndDate",
              { endDate: new Date("invalid") },
              { term: { endDate: d1.toISOString() } },
            ),
          ).not.toThrow();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // queuedApprovalId strict extraction & scheduled/nextRecruitment fail-closed checks
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.string(),
          fc.integer(),
          fc.record({ data: fc.constant(null) }),
          fc.record({ data: fc.record({ approvalId: fc.constant("") }) }),
          fc.record({ data: fc.record({ approvalId: fc.integer() }) }),
        ),
        safeIdArb(1, 20),
        (invalidErr, validId) => {
          expect(queuedApprovalId(invalidErr)).toBeUndefined();
          expect(queuedApprovalId({ data: { approvalId: validId } })).toBe(
            validId,
          );
          expect(
            scheduledRefreshApprovalReview("admin.cancelRefresh", { id: validId, expectedVersion: 1 }, { schedule: { id: validId, version: 2 } }),
          ).toBeNull();
          expect(
            nextRecruitmentApprovalReview("admin.refresh", {}, { nextRecruitment: null }),
          ).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// Cluster 3: Academics, Qualification, Assignment, Interviews, Discipline & Messaging
// ============================================================================
describe("Cluster 3: Academics, qualification, workload, interviews, discipline, messaging & announcements", () => {
  it("enforces currentAcademicInput / academicInput status-grade invariants (including .extend), normalizeGrade bounds, and historical CSV round-trip", () => {
    const extendedCurrentAcademic = currentAcademicInput.extend({
      userId: z.string().min(1),
    });

    fc.assert(
      fc.property(
        fc.constantFrom("REPORTED", "UNKNOWN", "GRADUATED", "NOT_APPLICABLE"),
        fc.option(fc.integer({ min: 1, max: 12 }), { nil: null }),
        schoolYearArb,
        fc.integer({ min: 0, max: 100 }),
        safeIdArb(1, 12),
        (status, gradeLevel, schoolYear, expectedProfileVersion, userId) => {
          const expectedValid =
            (status === "REPORTED" && gradeLevel !== null) ||
            (status !== "REPORTED" && gradeLevel === null);

          const basePayload = {
            status,
            gradeLevel,
            schoolYear,
            expectedProfileVersion,
          };
          expect(academicInput.safeParse(basePayload).success).toBe(
            expectedValid,
          );
          expect(currentAcademicInput.safeParse(basePayload).success).toBe(
            expectedValid,
          );
          expect(
            extendedCurrentAcademic.safeParse({ ...basePayload, userId })
              .success,
          ).toBe(expectedValid);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // normalizeGrade & academicSummary + needsAcademicConfirmationForParticipation
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.constantFrom("", "G", "g", "Grade ", "grade "),
        schoolYearArb,
        schoolYearArb,
        fc.option(boundedDateArb, { nil: null }),
        fc.boolean(),
        (grade, prefix, profileYear, currentYear, confirmedAt, reconfirmRequired) => {
          const norm = normalizeGrade(` ${prefix}${grade} `);
          expect(norm.gradeLevel).toBe(grade);
          expect(normalizeGrade(norm.rawGrade)).toEqual(norm);

          const rec: AcademicRecord = {
            status: "REPORTED",
            gradeLevel: grade,
            rawGrade: norm.rawGrade,
            schoolYear: profileYear,
            confirmedAt,
            reconfirmRequired,
          };
          const summary = academicSummary(rec, currentYear);
          const staleOrUnconfirmed =
            reconfirmRequired || !confirmedAt || profileYear !== currentYear;
          expect(summary.needsConfirmation).toBe(staleOrUnconfirmed);
          expect(needsAcademicConfirmationForParticipation(summary)).toBe(
            staleOrUnconfirmed,
          );

          // GRADUATED & NOT_APPLICABLE never need confirmation unless reconfirmRequired is true
          for (const terminalStatus of ["GRADUATED", "NOT_APPLICABLE"] as const) {
            const termSummary = academicSummary(
              {
                status: terminalStatus,
                gradeLevel: null,
                rawGrade: null,
                schoolYear: null,
                confirmedAt: null,
                reconfirmRequired,
              },
              currentYear,
            );
            expect(termSummary.expectedGraduationYear).toBeNull();
            expect(termSummary.needsConfirmation).toBe(reconfirmRequired);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Historical CSV export -> parse round-trip with formula-like values, commas, quotes, and nulls
    const safeCellTextArb = (min: number, max: number) =>
      fc
        .tuple(
          fc.constantFrom("", "=", "+", "-", "@", " "),
          fc.string({
            unit: fc.constantFrom(
              ..."abcdefghijklmnopqrstuvwxyz0123456789 ,\"'-_".split(""),
            ),
            minLength: min,
            maxLength: max,
          }),
        )
        .map(([p, s]) => `${p}${s}`.trim())
        .filter((s) => s.length >= min && s.length <= max);

    const histRowArb: fc.Arbitrary<HistoricalCorrectionRow> = fc.record({
      recordId: safeIdArb(2, 20),
      expectedFingerprint: hexStringArb(64),
      rawGrade: fc.option(safeCellTextArb(1, 20), { nil: null }),
      schoolYear: fc.option(schoolYearArb, { nil: null }),
      evidence: safeCellTextArb(1, 30),
      reason: safeCellTextArb(10, 40),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(histRowArb, {
          minLength: 1,
          maxLength: 8,
          selector: (r) => r.recordId,
        }),
        (rows) => {
          const csv = historicalCorrectionCsv(rows);
          const parsed = parseHistoricalCorrectionCsv(csv);
          expect(parsed).toEqual(rows);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    expect(HISTORICAL_CSV_COLUMNS).toHaveLength(6);
    expect(HISTORICAL_BATCH_LIMIT).toBe(50);
    expect(legacyAcademicRecordId("TUTOR", "t1")).toBe("legacy-tutor:t1");
    expect(legacyAcademicRecordId("TUTEE", "s1")).toBe("legacy-tutee:s1");
    expect(isHistoricalTutor({ status: "ACTIVE" })).toBe(false);
    expect(isHistoricalTutor({ status: "GRADUATED" })).toBe(true);
  });

  it("enforces assignment qualification partitioning, subject-availability grant filtering, and tutor workload group counting", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.record({ id: safeIdArb(1, 8), englishName: safeIdArb(1, 12) }),
          { minLength: 1, maxLength: 10, selector: (t) => t.id },
        ),
        fc.uniqueArray(safeIdArb(1, 8), { minLength: 1, maxLength: 4 }),
        fc.array(
          fc.record({ tutorId: safeIdArb(1, 8), subjectId: safeIdArb(1, 8) }),
          { maxLength: 15 },
        ),
        (tutors, subjectIds, grants) => {
          const groupedSingle = groupAssignmentTutors(
            tutors,
            subjectIds[0]!,
            grants,
          );
          expect(
            groupedSingle.qualified.length + groupedSingle.unqualified.length,
          ).toBe(tutors.length);
          const qSet = new Set(groupedSingle.qualified.map((t) => t.id));
          for (const u of groupedSingle.unqualified) {
            expect(qSet.has(u.id)).toBe(false);
          }

          const groupedMulti = groupAssignmentTutors(tutors, subjectIds, grants);
          // Multi-subject qualification is a superset of single-subject qualification
          const multiSet = new Set(groupedMulti.qualified.map((t) => t.id));
          for (const id of qSet) {
            expect(multiSet.has(id)).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // assignmentOperations, assignmentIdentity, qualificationSnapshot
    for (const op of assignmentOperations) {
      expect(isAssignmentOperation(op)).toBe(true);
    }
    expect(isAssignmentOperation("admin.createRoom")).toBe(false);

    fc.assert(
      fc.property(
        safeIdArb(1, 10),
        safeIdArb(1, 10),
        boundedDateArb,
        (a, b, dt) => {
          const left = {
            tutorId: a,
            subjectId: b,
            at: dt,
            ticket: "t-1",
            overrideTicket: "o-1",
          };
          const right = {
            at: new Date(dt.getTime()),
            subjectId: b,
            tutorId: a,
            ticket: "t-2",
            overrideTicket: "o-2",
          };
          expect(assignmentIdentity(left)).toBe(assignmentIdentity(right));
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    expect(
      qualificationSnapshot([
        { id: "s1", name: "Math" },
        { id: 123, name: "Bad" },
        null,
        "str",
      ]),
    ).toEqual([{ id: "s1", name: "Math" }]);

    // tutorSubjectRows ignores unapproved grants and never turns approval into willingness
    fc.assert(
      fc.property(
        safeIdArb(1, 8),
        fc.constantFrom("PENDING", "APPROVED", "REJECTED"),
        fc.boolean(),
        fc.boolean(),
        (tutorId, directStatus, subjectActive, levelActive) => {
          const subjects = [
            {
              id: "src",
              name: "Calculus BC",
              active: subjectActive,
              groupId: "g1",
              group: { name: "Math" },
              level: { name: "AP", active: levelActive },
            },
            {
              id: "dst",
              name: "Calculus AB",
              active: true,
              groupId: "g1",
              group: { name: "Math" },
              level: { name: "Honors", active: true },
            },
          ];
          const rows = tutorSubjectRows(
            tutorId,
            subjects,
            [{ tutorId, subjectId: "src", status: directStatus }],
            [
              { tutorId, sourceSubjectId: "src", subjectId: "src" },
              { tutorId, sourceSubjectId: "src", subjectId: "dst" },
              {
                tutorId: `${tutorId}_other`,
                sourceSubjectId: "src",
                subjectId: "dst",
              },
            ],
            [],
          );
          const dstRow = rows.find((r) => r.id === "dst")!;
          expect(dstRow.qualified).toBe(directStatus === "APPROVED");
          expect(dstRow.willing).toBeNull();
          expect(dstRow.inheritedFrom).toEqual(
            directStatus === "APPROVED" ? ["Calculus BC"] : [],
          );
          const srcRow = rows.find((r) => r.id === "src")!;
          expect(srcRow.inheritedFrom).toEqual([]);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // tutor-workload group collapse, partial replacement, and warning precedence
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.option(fc.integer({ min: 0, max: 4 }), { nil: null }),
        fc.constantFrom("ACTIVE", "OPTED_OUT", "ARCHIVED", "GRADUATED"),
        (groupValid, preferred, status) => {
          const pairings: AssignedBlock[] = [
            {
              id: "p1",
              tutorId: "t1",
              termId: "term1",
              groupId: "g1",
              groupValid,
              scheduleConfirmed: true,
              dayOfWeek: 1,
              startMin: 600,
              endMin: 660,
            },
            {
              id: "p2",
              tutorId: "t1",
              termId: "term1",
              groupId: "g1",
              groupValid,
              scheduleConfirmed: true,
              dayOfWeek: 1,
              startMin: 600,
              endMin: 660,
            },
          ];
          const blocks = assignedBlocks(pairings);
          expect(blocks).toHaveLength(groupValid ? 1 : 2);
          // Replacing only p1 leaves p2's block intact
          expect(
            proposedAssignedCount(blocks, [{ replacingPairingId: "p1" }]),
          ).toBe(1);
          // Replacing both drops all blocks
          expect(
            proposedAssignedCount(blocks, [
              { replacingPairingId: "p1" },
              { replacingPairingId: "p2" },
            ]),
          ).toBe(0);

          expect(effectivePreferredMaximum(status, preferred)).toBe(
            status === "ACTIVE" ? preferred : 0,
          );
          if (preferred === null) {
            expect(workloadWarning(2, 3, null)).toBeNull();
          } else {
            expect(workloadWarning(preferred, preferred + 1, preferred)).toBe(
              "proposedOver",
            );
            expect(workloadWarning(preferred + 1, preferred + 1, preferred)).toBe(
              "over",
            );
            expect(workloadWarning(preferred, preferred, preferred)).toBe(
              "reached",
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("enforces interview chair hierarchy, orderInterviews strict weak order, discipline standing/appeal transitions, messaging hierarchy, and announcement recipient precedence", () => {
    // Interview chair hierarchy across all 7 roles + forged roles
    fc.assert(
      fc.property(fc.oneof(roleArb, forgedRoleArb), (role) => {
        const directChair = isInterviewChairRole(role);
        const proposalChair = isInterviewRejectionProposalChairRole(role);
        if (directChair) expect(proposalChair).toBe(true);
        expect(directChair).toBe(role === "ADMIN" || role === "HEAD");
        expect(proposalChair).toBe(
          ["ADMIN", "HEAD", "COORDINATOR", "TUTOR"].includes(role),
        );

        // Messaging role hierarchy & destination
        const isSup = isMessageSupervisor(role);
        const isMgr = isMessageManager(role);
        if (isSup) expect(isMgr).toBe(true);
        expect(defaultMessageGroups(role)).toEqual(
          isMgr ? ["ALL_USERS"] : ["MANAGEMENT"],
        );
        expect(messageDestination(role)).toBe(
          isMgr ? "/admin/messages" : "/messages",
        );
      }),
      { numRuns: PROP_RUNS.standard },
    );
    expect(MESSAGE_ROLES).toHaveLength(7);
    expect(MESSAGE_GROUPS).toHaveLength(5);

    // orderInterviews permutation invariance & idempotence
    const interviewArb = fc.record({
      id: safeIdArb(1, 10),
      status: fc.constantFrom(
        "PENDING",
        "INTERVIEW",
        "ACCEPTED",
        "REJECTED",
        "RECALLED",
      ),
      isInvalid: fc.boolean(),
      interviewAt: fc.option(boundedDateArb, { nil: null }),
      decidedAt: fc.option(boundedDateArb, { nil: null }),
      updatedAt: boundedDateArb,
    });
    fc.assert(
      fc.property(
        fc.uniqueArray(interviewArb, {
          minLength: 1,
          maxLength: 12,
          selector: (r) => r.id,
        }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 12,
          maxLength: 12,
        }),
        (rows, keys) => {
          const permuted = permuteWithKeys(rows, keys);
          const orderedA = orderInterviews(rows);
          const orderedB = orderInterviews(permuted);
          expect(orderedA.map((r) => r.id)).toEqual(orderedB.map((r) => r.id));
          expect(orderInterviews(orderedA).map((r) => r.id)).toEqual(
            orderedA.map((r) => r.id),
          );
          // Group ordering: open-valid (0) <= open-invalid (1) <= closed (2)
          const groupOf = (r: (typeof rows)[number]) =>
            isOpenInterview(r) ? (r.isInvalid ? 1 : 0) : 2;
          for (let i = 1; i < orderedA.length; i++) {
            expect(groupOf(orderedA[i - 1]!)).toBeLessThanOrEqual(
              groupOf(orderedA[i]!),
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Discipline standing escalation & complete 6-state appeal transition matrix
    const cardArb: fc.Arbitrary<CardLike> = fc.record({
      color: fc.constantFrom<CardColor>("YELLOW", "RED"),
      reviewStatus: fc.constantFrom<CardReviewStatus>(
        "PENDING",
        "VALID",
        "INVALID",
      ),
    });
    fc.assert(
      fc.property(
        fc.array(cardArb, { maxLength: 16 }),
        fc.constantFrom<CardReviewStatus>("PENDING", "VALID", "INVALID"),
        fc.boolean(),
        fc.option(safeIdArb(1, 8), { nil: null }),
        (cards, status, overturn, reviewedById) => {
          const standing = disciplineStanding(cards);
          const withoutInvalid = disciplineStanding(
            cards.filter((c) => c.reviewStatus !== "INVALID"),
          );
          expect(standing).toEqual(withoutInvalid);
          expect(standing.effectiveReds).toBe(
            standing.validRed + Math.floor(standing.validYellow / YELLOW_PER_RED),
          );
          expect(standing.removalPending).toBe(
            standing.effectiveReds >= REDS_FOR_REMOVAL,
          );
          expect(
            standingFromCounts({
              validYellow: standing.validYellow,
              validRed: standing.validRed,
              pendingYellow: standing.pendingYellow,
              pendingRed: standing.pendingRed,
            }),
          ).toEqual(standing);

          const plan = planCardAppealDecision(status, overturn, reviewedById);
          if (status === "INVALID" && !overturn) {
            expect(plan.allowed).toBe(false);
          } else {
            expect(plan.allowed).toBe(true);
            if (plan.allowed) {
              expect(plan.nextAppealState).toBe(
                overturn ? "UPHELD" : "REJECTED",
              );
              expect(plan.shouldInvalidateCard).toBe(
                overturn && status !== "INVALID",
              );
              expect(plan.shouldRecordStaffReview).toBe(
                !overturn && status === "VALID" && reviewedById === null,
              );
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Announcement recipients: exclusion dominates inclusion; specific mode never broadcasts
    const candidateArb: fc.Arbitrary<AnnouncementCandidate> = fc.record({
      id: safeIdArb(1, 8),
      name: safeIdArb(1, 10),
      gradeLevel: fc.option(fc.integer({ min: 1, max: 12 }), { nil: null }),
      status: fc.constantFrom(
        "ACTIVE",
        "PENDING",
        "OPTED_OUT",
        "GRADUATED",
        "TRANSFERRED",
        "ARCHIVED",
      ),
      subjects: fc.array(fc.constantFrom("Math", "Physics", "English"), {
        maxLength: 3,
      }),
      activeTutees: fc.integer({ min: 0, max: 4 }),
    });
    fc.assert(
      fc.property(
        fc.uniqueArray(candidateArb, {
          minLength: 1,
          maxLength: 12,
          selector: (c) => c.id,
        }),
        fc.constantFrom("all" as const, "filtered" as const, "specific" as const),
        fc.array(fc.integer({ min: 1, max: 12 }), { maxLength: 3 }),
        fc.constantFrom("any" as const, "with" as const, "without" as const),
        fc.array(fc.integer({ min: 0, max: 11 }), { maxLength: 4 }),
        fc.array(fc.integer({ min: 0, max: 11 }), { maxLength: 4 }),
        (tutors, mode, grades, assignment, incIdx, excIdx) => {
          const includeTutorIds = incIdx
            .map((i) => tutors[i]?.id)
            .filter((id): id is string => Boolean(id));
          const excludeTutorIds = excIdx
            .map((i) => tutors[i]?.id)
            .filter((id): id is string => Boolean(id));
          const audience = announcementAudienceSchema.parse({
            mode,
            grades,
            assignment,
            includeTutorIds,
            excludeTutorIds,
          });
          const selected = selectAnnouncementRecipients(tutors, audience);
          const selectedIds = new Set(selected.map((t) => t.id));
          const excSet = new Set(excludeTutorIds);
          const incSet = new Set(includeTutorIds);

          for (const id of excSet) {
            expect(selectedIds.has(id)).toBe(false);
          }
          for (const id of incSet) {
            if (!excSet.has(id)) {
              expect(selectedIds.has(id)).toBe(true);
            }
          }
          if (mode === "specific") {
            for (const id of selectedIds) {
              expect(incSet.has(id)).toBe(true);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// Cluster 4: Multi-Step Lifecycle & Workflow State Machines
// ============================================================================
describe("Cluster 4: Crew signup, public signup transition, subject drop, profile completion & audit/recovery state machines", () => {
  it("resolveSignedInCrewView guards stale post-submit receipts and unlocks reapplication solely for REJECTED or ACCEPTED+EXPIRED", () => {
    const appArb: fc.Arbitrary<SignedInCrewApplicationSummary | null> =
      fc.option(
        fc.record({
          id: fc.constantFrom("app-1", "app-2", "app-3"),
          status: fc.constantFrom("PENDING", "ACCEPTED", "REJECTED"),
          invitationState: fc.option(
            fc.constantFrom<SignedInCrewInvitationState>(
              "AVAILABLE",
              "USED",
              "EXPIRED",
              "UNAVAILABLE",
            ),
            { nil: null },
          ),
        }),
        { nil: null },
      );

    const receiptArb: fc.Arbitrary<SignedInCrewPendingReceipt | null> =
      fc.option(
        fc.record({
          applicationId: fc.constantFrom("app-2", "app-3"),
          previousApplicationId: fc.option(fc.constantFrom("app-1", "app-2"), {
            nil: null,
          }),
        }),
        { nil: null },
      );

    fc.assert(
      fc.property(appArb, receiptArb, (application, pendingReceipt) => {
        const view = resolveSignedInCrewView({ application, pendingReceipt });

        const superseded =
          pendingReceipt === null ||
          (application !== null &&
            (application.id === pendingReceipt.applicationId ||
              application.id !== pendingReceipt.previousApplicationId));

        if (!superseded) {
          expect(view).toEqual({ kind: "pending", temporaryReceipt: true });
          return;
        }
        if (application?.status === "PENDING") {
          expect(view).toEqual({ kind: "pending", temporaryReceipt: false });
        } else if (application?.status === "ACCEPTED") {
          if (application.invitationState === "EXPIRED") {
            expect(view).toEqual({ kind: "form", priorOutcome: "EXPIRED" });
          } else {
            expect(view).toEqual({
              kind: "accepted",
              invitationState: application.invitationState ?? "UNAVAILABLE",
            });
          }
        } else {
          expect(view).toEqual({
            kind: "form",
            priorOutcome: application?.status === "REJECTED" ? "REJECTED" : null,
          });
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("publicSignupView & resolvePublicTransitionSchedule fail closed on corrupt closesAt/opensAt/executeAt and mismatched unresolved schedules", () => {
    const refreshStateArb = fc.constantFrom<PublicRefreshScheduleState>(
      "SCHEDULED",
      "COMPLETED",
      "CANCELLED",
      "BLOCKED",
      "FAILED",
    );

    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: 1, max: 30 }),
        fc.integer({ min: -10, max: 40 }),
        fc.boolean(),
        fc.boolean(),
        fc.option(
          fc.record({
            state: refreshStateArb,
            valid: fc.boolean(),
            offsetHours: fc.integer({ min: -24, max: 72 }),
          }),
          { nil: null },
        ),
        (openingDate, closeOffsetDays, nowOffsetHours, enabled, prepValid, refreshSpec) => {
          const openMs = openingDate.getTime();
          const closeMs = openMs + closeOffsetDays * 24 * 60 * 60 * 1000;
          const now = openMs + nowOffsetHours * 60 * 60 * 1000;
          const refresh = refreshSpec
            ? {
                executeAt: new Date(
                  openMs + refreshSpec.offsetHours * 60 * 60 * 1000,
                ).toISOString(),
                state: refreshSpec.state,
                valid: refreshSpec.valid,
              }
            : null;

          const transition: PublicSignupTransition = {
            serverNow: new Date(now).toISOString(),
            timeZone: "UTC",
            current: {
              termId: "q1",
              label: "26-27 Q1",
              kind: "quarter",
              window: {
                enabled: false,
                opensAt: null,
                closesAt: null,
                previewUrl: null,
              },
            },
            next: {
              label: "26-27 Q2",
              opensAt: openingDate.toISOString(),
              closesAt: new Date(closeMs).toISOString(),
              enabled,
              previewUrl: null,
              preparationValid: prepValid,
              refresh,
            },
          };

          const view = publicSignupView(transition, now);
          if (!prepValid) {
            expect(view.state).toBe("needsReview");
            expect(view.opensAt).toBeNull();
          } else if (refresh?.state === "CANCELLED") {
            expect(view.state).toBe("cancelled");
          } else if (
            refresh &&
            (!refresh.valid ||
              refresh.state === "BLOCKED" ||
              refresh.state === "FAILED")
          ) {
            expect(view.state).toBe("needsReview");
          } else if (!enabled || now >= closeMs) {
            expect(view.state).toBe("unavailable");
          } else if (
            refresh?.state === "SCHEDULED" &&
            Date.parse(refresh.executeAt) > openMs &&
            now < Date.parse(refresh.executeAt)
          ) {
            expect(view.state).toBe("needsReview");
          }

          // Corrupt closesAt MUST fail closed into needsReview when enabled & preparation/refresh healthy
          if (
            prepValid &&
            enabled &&
            (!refresh ||
              (refresh.valid &&
                refresh.state !== "CANCELLED" &&
                refresh.state !== "BLOCKED" &&
                refresh.state !== "FAILED"))
          ) {
            const corruptClose = publicSignupView(
              {
                ...transition,
                next: { ...transition.next!, closesAt: "not-a-valid-date" },
              },
              now,
            );
            expect(corruptClose.state).toBe("needsReview");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // resolvePublicTransitionSchedule: terminal prior-target schedules ignored, unresolved fail closed
    fc.assert(
      fc.property(
        schoolYearArb,
        fc.constantFrom("Q1", "Q2", "Q3", "Q4"),
        fc.boolean(),
        fc.boolean(),
        refreshStateArb,
        fc.boolean(),
        boundedDateArb,
        (year, quarter, sameTarget, semesterMode, state, valid, executeAt) => {
          const target = {
            destinationSchoolYear: year,
            destinationQuarter: quarter,
          };
          const scheduleQuarter = sameTarget
            ? quarter
            : quarter === "Q1"
              ? "Q2"
              : "Q1";
          const resolved = resolvePublicTransitionSchedule(
            {
              destinationSchoolYear: year,
              destinationQuarter: scheduleQuarter,
              semesterMode,
              executeAt,
              state,
              valid,
            },
            target,
          );
          const matchesTarget = sameTarget && !semesterMode;
          const terminal = state === "CANCELLED" || state === "COMPLETED";
          if (!matchesTarget && terminal) {
            expect(resolved).toEqual({ matchesSchedule: true, refresh: null });
          } else {
            expect(resolved.matchesSchedule).toBe(matchesTarget);
            expect(resolved.refresh?.state).toBe(state);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("subject-drop enforces 14-day cooldown boundaries, minimum-1-active-subject drop guard, and irreversible quarter-withdrawal requirement", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        safeIdArb(1, 10),
        fc.uniqueArray(safeIdArb(1, 10), { minLength: 1, maxLength: 4 }),
        (approvedAt, droppedSubjectId, otherChoices) => {
          const eligibleAt = computeSubjectDropReopenEligibleAt(approvedAt);
          expect(eligibleAt.getTime() - approvedAt.getTime()).toBe(
            SUBJECT_DROP_COOLDOWN_MS,
          );
          expect(SUBJECT_DROP_COOLDOWN_DAYS).toBe(14);

          const activeDrop: SubjectDropReviewLike = {
            kind: "SUBJECT_DROP",
            state: "APPROVED",
            subjectId: droppedSubjectId,
            reopenEligibleAt: eligibleAt,
            reopenedAt: null,
          };

          const beforeEnd = new Date(eligibleAt.getTime() - 1);
          const atEnd = new Date(eligibleAt.getTime());

          expect(isActiveSubjectDrop(activeDrop)).toBe(true);
          expect(canReopenSubjectDrop(activeDrop, beforeEnd)).toBe(false);
          expect(isSubjectDropLockedByCooldown(activeDrop, beforeEnd)).toBe(
            true,
          );
          expect(cooldownLockedDroppedSubjectIds([activeDrop], beforeEnd)).toEqual([
            droppedSubjectId,
          ]);

          expect(canReopenSubjectDrop(activeDrop, atEnd)).toBe(true);
          expect(isSubjectDropLockedByCooldown(activeDrop, atEnd)).toBe(false);
          expect(cooldownLockedDroppedSubjectIds([activeDrop], atEnd)).toEqual(
            [],
          );

          // Invalid reopenEligibleAt fails closed (stays locked, not reopenable)
          const corruptEligible: SubjectDropReviewLike = {
            ...activeDrop,
            reopenEligibleAt: "invalid-date",
          };
          expect(canReopenSubjectDrop(corruptEligible, atEnd)).toBe(false);
          expect(isSubjectDropLockedByCooldown(corruptEligible, atEnd)).toBe(
            true,
          );

          // Reopening transitions out of active drop, but requiresQuarterWithdrawal remains true
          const reopened: SubjectDropReviewLike = {
            ...activeDrop,
            reopenedAt: atEnd,
          };
          expect(isActiveSubjectDrop(reopened)).toBe(false);
          expect(activeDroppedSubjectIds([reopened])).toEqual([]);
          expect(canReopenSubjectDrop(reopened, atEnd)).toBe(false);
          expect(requiresQuarterWithdrawal({ reviews: [reopened] })).toBe(true);

          // Single-subject drop guard: always leaves >= 1 non-dropped choice
          const choices = [...new Set([droppedSubjectId, ...otherChoices])];
          expect(
            canRequestSubjectDrop(choices, droppedSubjectId, []),
          ).toBe(choices.length >= 2);
          expect(
            remainingActiveSubjectCount(choices, [droppedSubjectId]),
          ).toBe(choices.length - 1);
          expect(
            canRequestSubjectDrop(choices, droppedSubjectId, [droppedSubjectId]),
          ).toBe(false);

          // Priority timestamp uses priorityAt when set, else submittedAt
          expect(
            effectiveSignupPriorityAt({
              submittedAt: approvedAt,
              priorityAt: null,
            }).getTime(),
          ).toBe(approvedAt.getTime());
          expect(
            effectiveSignupPriorityAt({
              submittedAt: approvedAt,
              priorityAt: eligibleAt,
            }).getTime(),
          ).toBe(eligibleAt.getTime());
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("profile-completion converges without deadlock and enforces Latin name & profile policy schemas", () => {
    const nameFieldPolicyArb: fc.Arbitrary<NameFieldStates> = fc.record({
      firstName: fc.constantFrom("required", "optional", "hidden"),
      lastName: fc.constantFrom("required", "optional", "hidden"),
      preferredName: fc.constantFrom("required", "optional", "hidden"),
      alternativeNames: fc.constantFrom("required", "optional", "hidden"),
    });

    fc.assert(
      fc.property(
        roleArb,
        nameFieldPolicyArb,
        fc.boolean(),
        fc.integer({ min: 0, max: 4 }),
        schoolYearArb,
        (role, nameFieldPolicy, isActiveTutor, activeTimeSlotCount, currentSchoolYear) => {
          const blankNames = {
            firstName: "",
            lastName: "",
            preferredName: "",
            alternativeNames: "",
          };
          const missing = computeMissingProfileFields({
            role,
            username: null,
            names: blankNames,
            legacyName: null,
            nameFieldPolicy,
            academic: academicSummary(null, currentSchoolYear),
            currentSchoolYear,
            isActiveTutor,
            activeTimeSlotCount,
            selectedActiveSlotCount: 0,
            preferredAssignedBlocks: null,
            workloadPreferenceVersion: 0,
          });

          const completeDraft: ProfileCompletionDraft = {
            username: "student26",
            names: {
              firstName: "Alice",
              lastName: "Chen",
              preferredName: "Ali",
              alternativeNames: "陈爱丽",
            },
            academicStatus: "REPORTED",
            gradeLevel: 11,
            slotIds: ["slot-1"],
            preferredSessions: 2,
          };
          const ctx = {
            missing,
            nameFieldPolicy,
            originalNames: blankNames,
            legacyName: null,
            currentSchoolYear,
            offeredGrades: [9, 10, 11, 12],
          };

          // Convergence: filling all required fields satisfies readiness iff missing is non-empty
          expect(isProfileCompletionDraftReady(completeDraft, ctx)).toBe(
            missing.length > 0,
          );
          for (const field of missing) {
            expect(
              isProfileCompletionFieldReady(field, completeDraft, ctx),
            ).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // completeRequiredProfileInput strict status/grade coupling & profilePolicySchema sorting
    expect(
      completeRequiredProfileInput.safeParse({
        academics: { status: "REPORTED", gradeLevel: null },
        expectedProfileVersion: 0,
      }).success,
    ).toBe(false);
    expect(
      completeRequiredProfileInput.safeParse({
        academics: { status: "GRADUATED", gradeLevel: 12 },
        expectedProfileVersion: 0,
      }).success,
    ).toBe(false);
    expect(
      completeRequiredProfileInput.safeParse({
        academics: { status: "GRADUATED", gradeLevel: null },
        expectedProfileVersion: 0,
      }).success,
    ).toBe(true);

    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 12 }), {
          minLength: 1,
          maxLength: 12,
        }),
        (grades) => {
          const parsed = profilePolicySchema.parse({
            requireLatinNames: true,
            requireLatinLegalNames: true,
            offeredGrades: grades,
          });
          expect(parsed.offeredGrades).toEqual([...grades].sort((a, b) => a - b));
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // isLatinPrimaryName accepts NFC & NFD Latin names, rejects digits & non-Latin scripts
    expect(isLatinPrimaryName("Élodie O'Connor-Smith")).toBe(true);
    expect(isLatinPrimaryName("E\u0301lodie")).toBe(true);
    expect(isLatinPrimaryName("Alice123")).toBe(false);
    expect(isLatinPrimaryName("陈爱丽")).toBe(false);
    expect(isLatinPrimaryName("-Alice")).toBe(false);
    expect(isLatinPrimaryName("   ")).toBe(false);
  });

  it("enforces MVCC permutation invariance on auditChangeSummary, actor/reference safety, recoveryEvidenceMessage, and session flag states", () => {
    const rowArb = fc.record({
      id: safeIdArb(1, 8),
      name: safeIdArb(1, 10),
      active: fc.boolean(),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(rowArb, {
          minLength: 1,
          maxLength: 10,
          selector: (r) => r.id,
        }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 10,
          maxLength: 10,
        }),
        (rows, keys) => {
          const permuted = permuteWithKeys(rows, keys);
          const summary = auditChangeSummary({
            evidenceVersion: 1,
            changes: [
              {
                entity: "Tutor",
                write: "updateMany",
                before: rows.map((r) => ({ ...r, undoData: "secret-a" })),
                after: permuted.map((r) => ({ ...r, undoData: "secret-b" })),
              },
            ],
          });
          expect(summary).not.toBeNull();
          expect(summary?.positional).toBe(false);
          expect(summary?.counts).toEqual({ added: 0, removed: 0, changed: 0 });
          expect(summary?.comparisons).toEqual([]);

          // auditCapturedReferences resolves unique names and flags conflicting same-side duplicates
          const refs = auditCapturedReferences([
            {
              entity: "Tutor",
              beforeRecord: { id: rows[0]!.id, name: "Alpha" },
              afterRecord: { id: rows[0]!.id, name: "Beta" },
            },
          ]);
          expect(refs.resolve("Pairing", "tutorId", rows[0]!.id, "before")).toEqual({
            state: "recorded",
            name: "Alpha",
          });
          expect(
            auditComparisonIdentity({
              beforeRecord: { name: "Alpha" },
              afterRecord: { name: "Beta" },
              fields: [],
            }),
          ).toBe("Alpha → Beta");
          expect(auditDirectField("/a~1b~0")).toBe("a/b~");
          expect(auditDirectField("/a/b")).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // auditActors & auditActorLabel: current wins over history, id !== label, no @@ doubling
    fc.assert(
      fc.property(
        safeIdArb(2, 10),
        safeIdArb(2, 10),
        safeIdArb(2, 10),
        (id1, id2Raw, handle) => {
          const id2 = id2Raw === id1 ? `${id2Raw}_2` : id2Raw;
          const actors = auditActors(
            [{ id: id1, name: id1, username: `@${handle}` }],
            [
              { userId: id1, userName: "Stale Historical Name" },
              { userId: id2, userName: "Former Staff" },
            ],
          );
          const current = actors.find((a) => a.id === id1)!;
          const former = actors.find((a) => a.id === id2)!;
          expect(current.former).toBe(false);
          expect(current.label).toBeNull();
          const currentLabel = auditActorLabel(current, {
            unnamed: "Unnamed",
            former: "Former",
          });
          expect(currentLabel).toBe(`@${handle}`);
          expect(currentLabel).not.toContain("@@");
          expect(former.former).toBe(true);
          expect(
            auditActorLabel(former, { unnamed: "Unnamed", former: "Former" }),
          ).toBe("Former Staff · Former");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // recoveryEvidenceMessage & session-flag-state
    for (const [key, value] of Object.entries(RECOVERY_EVIDENCE)) {
      expect(recoveryEvidenceMessage(value)).toEqual({ key });
    }
    expect(recoveryEvidenceMessage(recoveryCoveragePrefix)).toBeUndefined();
    expect(recoveryEvidenceMessage(`${recoveryCoveragePrefix}User`)).toEqual({
      key: "missingCoverage",
      values: { tables: "User" },
    });
    expect(recoveryEvidenceMessage(`${recoveryEventPrefix}.`)).toBeUndefined();
    expect(
      recoveryEvidenceMessage(`${recoveryEventPrefix}CUSTOM_EVENT.`),
    ).toEqual({
      key: "unsupportedEvent",
      values: { kind: "CUSTOM_EVENT" },
    });
    expect(SESSION_FLAG_FILTERS).toEqual([...SESSION_FLAG_STATES, "ALL"]);

    // reverseObjectKeys sanity with canonicalJson key-order invariance
    fc.assert(
      fc.property(
        fc.dictionary(
          safeIdArb(1, 8),
          fc.oneof(fc.integer(), fc.string(), fc.boolean()),
          {
            minKeys: 1,
            maxKeys: 6,
            noNullPrototype: true,
          },
        ),
        (obj) => {
          const a = { authorityContext: { v: 1 }, payload: obj };
          const b = {
            payload: reverseObjectKeys(obj),
            authorityContext: { v: 1 },
          };
          expect(fingerprint(a)).toBe(fingerprint(b));
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // recoveryDraftReference strict schema bounds
    fc.assert(
      fc.property(
        safeIdArb(1, 30),
        fc.integer({ min: 1, max: 1000 }),
        (draftId, expectedVersion) => {
          expect(
            recoveryDraftReference.safeParse({ draftId, expectedVersion })
              .success,
          ).toBe(true);
          expect(
            recoveryDraftReference.safeParse({
              draftId,
              expectedVersion: 0,
            }).success,
          ).toBe(false);
          expect(
            recoveryDraftReference.safeParse({
              draftId,
              expectedVersion,
              extra: true,
            }).success,
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("multi-step stateful subject-drop and public-signup-transition sequences maintain monotonicity and deadlock-freedom", () => {
    // 1. Multi-step subject-drop lifecycle simulation
    const stepArb = fc.oneof(
      fc.record({ type: fc.constant("assign" as const) }),
      fc.record({
        type: fc.constant("drop" as const),
        subject: fc.constantFrom("math", "econ", "phys"),
      }),
      fc.record({
        type: fc.constant("advanceDays" as const),
        days: fc.integer({ min: 1, max: 15 }),
      }),
      fc.record({
        type: fc.constant("reopen" as const),
        subject: fc.constantFrom("math", "econ", "phys"),
      }),
    );

    fc.assert(
      fc.property(
        boundedDateArb,
        fc.array(stepArb, { minLength: 1, maxLength: 14 }),
        (startDate, steps) => {
          const choices = ["math", "econ", "phys"];
          let nowMs = startDate.getTime();
          let firstAssignedAt: Date | null = null;
          let everRequiredWithdrawal = false;
          const reviews: SubjectDropReviewLike[] = [];

          for (const step of steps) {
            const now = new Date(nowMs);
            if (step.type === "assign") {
              firstAssignedAt ??= now;
            } else if (step.type === "drop") {
              const activeDrops = activeDroppedSubjectIds(reviews);
              if (canRequestSubjectDrop(choices, step.subject, activeDrops)) {
                reviews.push({
                  kind: "SUBJECT_DROP",
                  state: "APPROVED",
                  subjectId: step.subject,
                  reopenEligibleAt: computeSubjectDropReopenEligibleAt(now),
                  reopenedAt: null,
                });
                // Remaining active count stays >= 1
                expect(
                  remainingActiveSubjectCount(
                    choices,
                    activeDroppedSubjectIds(reviews),
                  ),
                ).toBeGreaterThanOrEqual(1);
              }
            } else if (step.type === "advanceDays") {
              nowMs += step.days * 24 * 60 * 60 * 1000;
            } else if (step.type === "reopen") {
              const target = reviews.find(
                (r) =>
                  r.subjectId === step.subject && canReopenSubjectDrop(r, now),
              );
              if (target) {
                target.reopenedAt = now;
                expect(isActiveSubjectDrop(target)).toBe(false);
              }
            }

            // Irreversible ratchet: once withdrawal is required, no later reopen/advance restores free recall
            const needsWithdrawal = requiresQuarterWithdrawal({
              firstAssignedAt,
              reviews,
            });
            if (everRequiredWithdrawal) {
              expect(needsWithdrawal).toBe(true);
            }
            if (needsWithdrawal) {
              everRequiredWithdrawal = true;
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // 2. Monotonic timeline sweep on healthy SCHEDULED next transition (executeAt <= opening < closing)
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: 1, max: 48 }),
        fc.integer({ min: 1, max: 48 }),
        (execDate, openGapHours, closeGapHours) => {
          const execMs = execDate.getTime();
          const openMs = execMs + openGapHours * 60 * 60 * 1000;
          const closeMs = openMs + closeGapHours * 60 * 60 * 1000;
          const transition: PublicSignupTransition = {
            serverNow: execDate.toISOString(),
            timeZone: "UTC",
            current: {
              termId: "q1",
              label: "26-27 Q1",
              kind: "quarter",
              window: {
                enabled: false,
                opensAt: null,
                closesAt: null,
                previewUrl: null,
              },
            },
            next: {
              label: "26-27 Q2",
              opensAt: new Date(openMs).toISOString(),
              closesAt: new Date(closeMs).toISOString(),
              enabled: true,
              previewUrl: null,
              preparationValid: true,
              refresh: {
                executeAt: execDate.toISOString(),
                state: "SCHEDULED",
                valid: true,
              },
            },
          };

          const states = [
            execMs - 1000,
            execMs,
            openMs - 1,
            openMs,
            closeMs - 1,
            closeMs,
            closeMs + 1000,
          ].map((t) => publicSignupView(transition, t).state);

          expect(states).toEqual([
            "scheduled",
            "pendingActivation",
            "pendingActivation",
            "pendingActivation",
            "pendingActivation",
            "unavailable",
            "unavailable",
          ]);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});
