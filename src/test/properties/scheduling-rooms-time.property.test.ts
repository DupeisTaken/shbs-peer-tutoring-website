import { TRPCError } from "@trpc/server";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  resolveEffectiveMeetingStatus,
  resolveTermForMeetingDate,
  type MeetingTermWindow,
  type MeetingTutorAccountInfo,
} from "~/lib/meeting-quarter";
import { rankMutualAvailability } from "~/lib/mutual-availability";
import {
  sameNextRecruitmentTarget,
  type NextRecruitmentTarget,
} from "~/lib/next-recruitment";
import {
  pairingGroupEligibility,
  type EligibilityPairing,
} from "~/lib/pairing-group-eligibility";
import {
  combineSelectionOptions,
  MAX_COMBINED_ASSIGNMENTS,
  resolveCombineAddition,
  resolveCombineRemoval,
  type CombineSelectableEntry,
} from "~/lib/pairing-group-selection";
import { pairingEntries, type GroupablePairing } from "~/lib/pairing-groups";
import {
  isCombinedGroupRestorationEligible,
  type CombinedGroupRestorationMember,
} from "~/server/discipline/removal";
import {
  pairingScheduleSortValue,
  pairingScheduleText,
} from "~/lib/pairing-schedule";
import {
  DEFAULT_PROGRAM_TIMING_SETTINGS,
  PROGRAM_TIMING_BOUNDS,
  programTimingSettingsSchema,
} from "~/lib/program-timing";
import {
  isValidDateKey,
  parseTermDateKey,
  termDateKey,
} from "~/lib/period-end-date";
import { approvalPresentation } from "~/lib/approval-presentation";
import { approvalReview } from "~/lib/approval-review";
import {
  compareOwnedOfferResponses,
  extraSessionWindowStatus,
  isPendingResponseDueTimeout,
  selectOwnedSuggestionTutee,
} from "~/lib/session-planning";
import {
  allowedTutorAttendanceStatuses,
  areAllCohortTuteesExcused,
  canSelfExcuseBeforeCutoff,
  classifyTuteeExcuseSubmission,
  countEffectiveExcusedAbsenceKeys,
  defaultTutorAttendanceStatus,
  isEffectiveTuteeExcuse,
  planExcuseAutoRedCard,
  resolveLocalWallClockToUtc,
  resolveTuteeExcuseCutoff,
  selectAutoExcuseCardsToInvalidateOnRevocation,
  tuteeExcuseCutoffDateKey,
  type TuteeExcuseCountRecord,
  type TuteeExcuseStatus,
} from "~/lib/tutee-excuse";
import {
  blockOverlapsSlot,
  slotBlockingReasons,
  summarizeRoomCatalogSlots,
  summarizeSharedRoomRules,
} from "~/lib/room-schedule-summary";
import {
  crossesSemester,
  crossesYear,
  graduationYear,
  isSchoolYear,
  nextPeriod,
  nextSchoolYear,
  prevSchoolYear,
  QUARTERS,
  quarterSemester,
  schoolYearEndYear,
  SEMESTERS,
  semesterQuarters,
  type Period,
  type Quarter,
  type Semester,
} from "~/lib/period";
import {
  canExcusePersonalMeeting,
  MEETING_EXCUSE_CUTOFF_MS,
  personalSchedulePage,
} from "~/lib/personal-schedule";
import {
  findTutorScheduleConflict,
  plannedIntervalsOverlap,
  type PlannedInterval,
  type TutorPlannedBooking,
  type TutorPlannedSchedule,
} from "~/lib/planned-scheduling";
import { programCalendarWrite } from "~/lib/program-calendar";
import {
  createProgramDateTimeParser,
  isProgramTimeZone,
  parseProgramDateTime,
  programDateKey,
  programDateTimeInput,
  programDayEnd,
  programDayStart,
  programWallClock,
  storedCalendarDateKey,
} from "~/lib/program-time";
import { recruitmentStatus, type RecruitmentWindow } from "~/lib/recruitment";
import {
  rankRoomCandidates,
  type RoomCandidate,
  type RoomMode,
} from "~/lib/room-allocation";
import {
  batchCreateRoomBlocksSchema,
  createRoomBlockSchema,
} from "~/lib/room-blocks";
import { roomReference } from "~/lib/room-reference";
import {
  isCohortInHistoryAgenda,
  isCohortInUpcomingAgenda,
  sessionDeepLinkView,
  upcomingPreview,
  type SchedulePreviewItem,
} from "~/lib/schedule-overview";
import {
  baselineCalendarWeekday,
  timetableWeekdayMatchesPlan,
} from "~/server/session-planning/room-occupancy";
import {
  assignmentRoster,
  cohortTimetableWeekdayMatchesPlan,
  expectedAssignmentRoster,
  isAutoPublicationWindowEligible,
  isFormalizableSuggestion,
  resolveSessionNoticeSubjectLabel,
} from "~/server/session-planning";
import {
  findParticipantScheduleConflict,
  resolvePairingGroupPrimaryAfterRemoval,
  scheduleParticipantKeys,
  type ParticipantIdentityMaps,
  type ParticipantPlannedSchedule,
} from "~/server/tutor-scheduling";
import {
  isLiveRequestExecutionAssignment,
  pairingDeletionGuardBlocker,
  type PairingDeletionGuardCounts,
  type PairingRequestExecutionCandidate,
} from "~/server/session-planning/deletion-guards";
import {
  createSchoolCalendarSnapshot,
  groupSchoolCalendarHolidays,
  nextCalendarDate,
  resolveSchoolCalendarDay,
  schoolCalendarHolidayUnionDates,
  schoolCalendarRangeDates,
  type SchoolCalendarHolidayDay,
  type SchoolCalendarOverride,
} from "~/lib/school-calendar";
import {
  combineSessionSubjects,
  consolidateSessionBlocks,
  consolidateStudentSessionBlocks,
  isPrimaryBlockSession,
  paginateStudentSessionBlocks,
  selectBlockFeedback,
  sessionBlockKey,
  summarizeBlockAttendance,
  summarizeTuteeBlockAttendance,
  summarizeTutorSessionBlocks,
  type SessionBlockIdentifier,
  type SessionBlockRow,
} from "~/lib/session-blocks";
import {
  areAllScheduledCohortParticipantsExcused,
  computeSessionCalendarRevision,
  isParticipantEffectivelyExcused,
  MAX_ICS_SEQUENCE,
  renderSessionCalendar,
  type SessionCalendarEvent,
} from "~/lib/session-calendar";
import {
  addPlanningDays,
  eligibleExtraPairingDefaultDate,
  isOddSessionTime,
  nextRecurringEffectiveDate,
  NORMAL_TUTORING_END_MIN,
  NORMAL_TUTORING_START_MIN,
  oneNegotiationAction,
  PLANNED_SESSION_MINUTES,
  plannedWindow,
  planningWeeks,
  RESPONSE_WINDOW_MS,
  responseDeadline,
  weekCutoffDate,
} from "~/lib/session-planning";
import { formatWeekday, hmToMin, minToHm } from "~/lib/time";
import {
  tutorUpcoming,
  type UpcomingInterview,
  type UpcomingPairing,
} from "~/lib/tutor-upcoming";
import {
  assignedBlocks,
  effectivePreferredMaximum,
  proposedAssignedCount,
  workloadWarning,
  type AssignedBlock,
  type WorkloadProposal,
} from "~/lib/tutor-workload";
import {
  isRegularTutoringPaused,
  isRegularTutoringPausedAt,
  tutoringPauseSemanticRanges,
  type TutoringPauseRange,
  type TutoringPolicyRevision,
} from "~/lib/tutoring-policy";
import { meetingPeriodsOverlap } from "~/server/meeting-periods";
import {
  assertRoomVersion,
  roomUnitSchedule,
  type RoomUnitMember,
} from "~/server/room-allocation";
import { isScheduleAllowedByRoom } from "~/server/room-bookings";
import { roomOrderInput } from "~/server/room-order";
import {
  schoolCalendarNotificationId,
  schoolCalendarReminderDue,
} from "~/server/school-calendar-notifications";
import {
  partitionReleasedPairingIds,
  resolvePairingGroupScheduleTransition,
  shouldClearReleasedPairingRoom,
} from "~/server/pairing-groups";
import { resolveWorkerWakeAfterTick } from "~/server/program/scheduled-refresh-worker";
import {
  isNotifyTrackedModel,
  notificationsForModelMutation,
  SCHEDULE_MODELS,
  SCHEDULING_DIRTY_SOURCE_MODELS,
  WRITE_METHODS,
} from "~/server/realtime/model-channels";
import {
  areAllScheduledParticipantsExcusedWithoutPresentAttendance,
  computeRecordedAttendanceRevision,
  expandConsolidatedTuteeIds,
  isParticipantExcusedWithoutPresentAttendance,
  recordedPresentTuteeIds,
  type CalendarRecordedSessionSnapshot,
} from "~/server/session-planning-calendar";
import {
  canDeliverSessionNoticeToAccount,
  resolveSessionNoticeDestination,
  resolveSessionNoticeRecipientRole,
  resolveSessionPlanningWakeAfterTick,
  type SessionNoticeRecipientRole,
} from "~/server/session-planning-delivery";
import {
  SESSION_NOTICE_PRIORITY,
  sessionNoticePriority,
} from "~/server/session-planning/notice-priority";
import {
  effectiveOfferCutoffAt,
  isPendingOfferHoldLive,
} from "~/server/session-planning/refresh-boundary";
import {
  sessionNoticeContext,
  sessionPlanningNoticeCopy,
} from "~/server/session-planning-notice-copy";
import { resolveStudentDeadlineWakeAfterTick } from "~/server/student-deadline-worker";
import {
  createParticipantOverlapChecker,
  participantsOverlap,
} from "~/server/session-planning/participants";
import {
  capturePublicationNotice,
  queuePublicationNotices,
  type PublicationAssignmentSubject,
  type PublicationContinuationMember,
  type PublicationNoticeInput,
} from "~/server/session-planning/publication-notices";
import {
  sessionExceedsRefresh,
  sessionRefreshSuppressed,
  sessionRequestSourceSuppressed,
  type SessionRefreshSchedule,
} from "~/server/session-planning/refresh-boundary";
import { recordScheduledRefreshFailure } from "~/server/program/scheduled-refresh";
import type { DomainDb } from "~/server/transactions";
import {
  isOrdinaryRegularCohort,
  type OrdinaryCohortCandidate,
} from "~/server/session-planning/room-occupancy";
import { workloadPreferenceInput } from "~/server/tutor-workload";
import {
  boundedDateArb,
  IANA_TIME_ZONES,
  ianaTimeZoneArb,
  isoDateKeyArb,
  permuteWithKeys,
  PROP_RUNS,
  prototypeKeyArb,
  safeIdArb,
  schoolYearArb,
} from "./helpers";

const NON_DST_ZONES = ["UTC", "Asia/Shanghai", "Asia/Kolkata"] as const;
const nonDstZoneArb = fc.constantFrom(...NON_DST_ZONES);
const nonAmbiguous22ZoneArb = fc.constantFrom(
  "UTC",
  "Asia/Shanghai",
  "America/New_York",
  "Europe/London",
  "Asia/Kolkata",
  "Pacific/Chatham",
);

const weekdayArb = fc.integer({ min: 1, max: 7 });
const quarterArb: fc.Arbitrary<Quarter> = fc.constantFrom(...QUARTERS);
const semesterArb: fc.Arbitrary<Semester> = fc.constantFrom(...SEMESTERS);
const roomModeArb: fc.Arbitrary<RoomMode> = fc.constantFrom(
  "AUTO",
  "FIXED",
  "NONE",
  "LEGACY",
);

const validIntervalArb: fc.Arbitrary<PlannedInterval> = fc
  .tuple(
    weekdayArb,
    fc.integer({ min: 0, max: 1439 }),
    fc.integer({ min: 1, max: 1440 }),
  )
  .map(([dayOfWeek, a, b]) => {
    const startMin = Math.min(a, b);
    const endMin = startMin === Math.max(a, b) ? Math.min(1440, startMin + 1) : Math.max(a, b);
    return {
      dayOfWeek,
      startMin: startMin === endMin ? startMin - 1 : startMin,
      endMin,
    };
  });

const mondayDateKeyArb: fc.Arbitrary<string> = fc
  .integer({ min: 0, max: 750 })
  .map((weeks) => addPlanningDays("2020-01-06", weeks * 7));

const subjectTokenArb = fc.constantFrom(
  "Math",
  "Physics",
  "Chemistry",
  "Biology",
  "English",
  "History",
);

const shortTuteeIdArb = fc.constantFrom("t1", "t2", "t3", "t4", "t5");

const minuteTruncatedDateArb: fc.Arbitrary<Date> = boundedDateArb.map(
  (d) => new Date(Math.floor(d.getTime() / 60_000) * 60_000),
);

function sortedUniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// ============================================================================
// 1. Merged pairing-group session block consolidation (cc1c9b6db / #948)
// ============================================================================
describe("1. Merged pairing-group session block consolidation (cc1c9b6db / #948)", () => {
  type RichBlockRow = SessionBlockRow & {
    createdAt: Date;
    pairing: { subject: string };
    tutees: readonly { tuteeId: string }[];
    tutorId: string;
  };

  /** Generates session rows grouped into valid blocks (each block has one primary row). */
  const sessionBlockRowsArb: fc.Arbitrary<RichBlockRow[]> = fc
    .array(
      fc.record({
        primaryId: safeIdArb(3, 12),
        siblingCount: fc.integer({ min: 0, max: 3 }),
        standaloneNullMerge: fc.boolean(),
        tutorId: fc.constantFrom("tutor-a", "tutor-b", "tutor-c"),
        date: boundedDateArb,
        createdAt: boundedDateArb,
        primaryShQuarters: fc.integer({ min: 0, max: 20 }),
        siblingShQuarters: fc.array(fc.integer({ min: 0, max: 12 }), {
          minLength: 3,
          maxLength: 3,
        }),
        primarySubject: subjectTokenArb,
        siblingSubjects: fc.array(subjectTokenArb, { minLength: 3, maxLength: 3 }),
        primaryTutees: fc.uniqueArray(shortTuteeIdArb, {
          minLength: 0,
          maxLength: 4,
        }),
        siblingTutees: fc.array(
          fc.uniqueArray(shortTuteeIdArb, { minLength: 0, maxLength: 4 }),
          { minLength: 3, maxLength: 3 },
        ),
      }),
      { minLength: 0, maxLength: 8 },
    )
    .map((groups) => {
      const rows: RichBlockRow[] = [];
      for (const [gIdx, g] of groups.entries()) {
        const primaryId = `b${gIdx}_${g.primaryId}`;
        const mergeGroupId =
          g.siblingCount === 0 && g.standaloneNullMerge ? null : primaryId;
        rows.push({
          id: primaryId,
          mergeGroupId,
          tutorId: g.tutorId,
          date: g.date,
          createdAt: g.createdAt,
          shCount: g.primaryShQuarters * 0.25,
          pairing: { subject: g.primarySubject },
          tutees: g.primaryTutees.map((tuteeId) => ({ tuteeId })),
        });
        for (let s = 0; s < g.siblingCount; s++) {
          const shQ = g.siblingShQuarters[s] ?? 0;
          const subj = g.siblingSubjects[s] ?? g.primarySubject;
          const tuteeIds = g.siblingTutees[s] ?? [];
          rows.push({
            id: `${primaryId}_s${s}`,
            mergeGroupId: primaryId,
            tutorId: g.tutorId,
            date: new Date(g.date.getTime() + (s + 1) * 1000),
            createdAt: new Date(g.createdAt.getTime() + (s + 1) * 1000),
            shCount: shQ * 0.25,
            pairing: { subject: subj },
            tutees: tuteeIds.map((tuteeId) => ({ tuteeId })),
          });
        }
      }
      return rows;
    });

  it("sessionBlockKey and isPrimaryBlockSession obey primary/sibling identity laws", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        fc.option(safeIdArb(1, 16), { nil: null }),
        (id, mergeGroupId) => {
          const row: SessionBlockIdentifier = { id, mergeGroupId };
          expect(sessionBlockKey(row)).toBe(mergeGroupId ?? id);
          expect(isPrimaryBlockSession(row)).toBe(
            mergeGroupId === null || mergeGroupId === id,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("combineSessionSubjects trims, skips blank entries, deduplicates preserving order, and is idempotent", () => {
    const rawSubjectArb = fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.constant(""),
      fc.constant("   \t "),
      fc
        .tuple(
          fc.constantFrom("", " ", "  "),
          subjectTokenArb,
          fc.constantFrom("", " ", "  "),
        )
        .map(([l, s, r]) => `${l}${s}${r}`),
    );

    fc.assert(
      fc.property(
        fc.array(rawSubjectArb, { minLength: 0, maxLength: 10 }),
        (subjects) => {
          const combined = combineSessionSubjects(subjects);
          const expectedUnique: string[] = [];
          for (const raw of subjects) {
            const trimmed = raw?.trim();
            if (trimmed && !expectedUnique.includes(trimmed)) {
              expectedUnique.push(trimmed);
            }
          }
          expect(combined).toBe(expectedUnique.join(" + "));

          // Idempotence when re-combining split segments
          const parts = combined === "" ? [] : combined.split(" + ");
          expect(combineSessionSubjects(parts)).toBe(combined);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("consolidateSessionBlocks conserves block count and shCount sum, deduplicates subjects/tutees, is idempotent, and is permutation-invariant on primary selection", () => {
    fc.assert(
      fc.property(
        sessionBlockRowsArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 32, maxLength: 32 }),
        (rows, permKeys) => {
          const consolidated = consolidateSessionBlocks(rows);

          // 1. Block count conservation
          const expectedKeys = new Set(rows.map(sessionBlockKey));
          expect(consolidated.length).toBe(expectedKeys.size);

          // 2. shCount sum conservation (exact with quarter-hour increments)
          const inputShSum = rows.reduce((sum, r) => sum + r.shCount, 0);
          const outputShSum = consolidated.reduce((sum, r) => sum + r.shCount, 0);
          expect(outputShSum).toBe(inputShSum);

          // 3. Idempotence
          const twice = consolidateSessionBlocks(consolidated);
          expect(twice).toEqual(consolidated);

          // 4. Primary precedence, subject & tutee deduplication
          for (const block of consolidated) {
            expect(isPrimaryBlockSession(block)).toBe(true);
            const blockKey = sessionBlockKey(block);
            const members = rows.filter((r) => sessionBlockKey(r) === blockKey);
            const expectedTutees = sortedUniqueStrings(
              members.flatMap((m) => m.tutees.map((t) => t.tuteeId)),
            );
            const actualTutees = block.tutees.map((t) => t.tuteeId);
            expect(new Set(actualTutees).size).toBe(actualTutees.length);
            expect(sortedUniqueStrings(actualTutees)).toEqual(expectedTutees);

            const expectedSubjects = sortedUniqueStrings(
              members.map((m) => m.pairing.subject.trim()).filter(Boolean),
            );
            const actualSubjects = block.pairing.subject.split(" + ");
            expect(new Set(actualSubjects).size).toBe(actualSubjects.length);
            expect(sortedUniqueStrings(actualSubjects)).toEqual(expectedSubjects);
          }

          // 5. Permutation invariance (order of blocks, primary IDs, shCount, subject/tutee sets)
          const permuted = permuteWithKeys(rows, permKeys);
          const consolidatedPerm = consolidateSessionBlocks(permuted);
          expect(consolidatedPerm.map((b) => b.id)).toEqual(
            consolidated.map((b) => b.id),
          );
          expect(consolidatedPerm.map((b) => b.shCount)).toEqual(
            consolidated.map((b) => b.shCount),
          );
          for (let i = 0; i < consolidated.length; i++) {
            const a = consolidated[i];
            const b = consolidatedPerm[i];
            if (!a || !b) continue;
            expect(sortedUniqueStrings(a.pairing.subject.split(" + "))).toEqual(
              sortedUniqueStrings(b.pairing.subject.split(" + ")),
            );
            expect(sortedUniqueStrings(a.tutees.map((t) => t.tuteeId))).toEqual(
              sortedUniqueStrings(b.tutees.map((t) => t.tuteeId)),
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("summarizeTutorSessionBlocks counts distinct blocks and conserves earned hours under permutation", () => {
    fc.assert(
      fc.property(
        sessionBlockRowsArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 32, maxLength: 32 }),
        (rows, permKeys) => {
          const summary = summarizeTutorSessionBlocks(rows);
          const permSummary = summarizeTutorSessionBlocks(
            permuteWithKeys(rows, permKeys),
          );
          expect(permSummary).toEqual(summary);

          const tutors = new Set(rows.map((r) => r.tutorId));
          expect(summary.size).toBe(tutors.size);
          for (const tutorId of tutors) {
            const tutorRows = rows.filter((r) => r.tutorId === tutorId);
            const expectedSessions = new Set(tutorRows.map(sessionBlockKey)).size;
            const expectedEarned = tutorRows.reduce((s, r) => s + r.shCount, 0);
            expect(summary.get(tutorId)).toEqual({
              sessions: expectedSessions,
              earned: expectedEarned,
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("summarizeBlockAttendance counts distinct (block, tuteeId) pairs with primary status precedence", () => {
    type AttStatus = "PRESENT" | "ABSENT" | "LATE" | "EXCUSED";
    const statusArb: fc.Arbitrary<AttStatus> = fc.constantFrom(
      "PRESENT",
      "ABSENT",
      "LATE",
      "EXCUSED",
    );

    const attendanceScenarioArb = fc
      .array(
        fc.record({
          blockIdx: fc.integer({ min: 0, max: 4 }),
          tuteeId: shortTuteeIdArb,
          primaryStatus: statusArb,
          siblingStatuses: fc.array(statusArb, { minLength: 0, maxLength: 3 }),
        }),
        { minLength: 0, maxLength: 10 },
      )
      .map((entries) => {
        // Ensure at most one primary row per (block, tuteeId)
        const seen = new Set<string>();
        const rows: {
          tuteeId: string;
          status: AttStatus;
          session: SessionBlockIdentifier;
        }[] = [];
        const expectedByPair = new Map<string, AttStatus>();
        for (const [idx, e] of entries.entries()) {
          const blockId = `blk_${e.blockIdx}`;
          const pairKey = `${blockId}:${e.tuteeId}`;
          if (seen.has(pairKey)) continue;
          seen.add(pairKey);
          expectedByPair.set(pairKey, e.primaryStatus);
          rows.push({
            tuteeId: e.tuteeId,
            status: e.primaryStatus,
            session: { id: blockId, mergeGroupId: blockId },
          });
          for (const [sIdx, sStatus] of e.siblingStatuses.entries()) {
            rows.push({
              tuteeId: e.tuteeId,
              status: sStatus,
              session: { id: `${blockId}_sib_${idx}_${sIdx}`, mergeGroupId: blockId },
            });
          }
        }
        return { rows, expectedByPair };
      });

    fc.assert(
      fc.property(
        attendanceScenarioArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 40, maxLength: 40 }),
        ({ rows, expectedByPair }, permKeys) => {
          const permuted = permuteWithKeys(rows, permKeys);
          const counts = summarizeBlockAttendance(permuted);

          const expectedCounts = new Map<AttStatus, number>();
          for (const status of expectedByPair.values()) {
            expectedCounts.set(status, (expectedCounts.get(status) ?? 0) + 1);
          }

          expect(counts).toEqual(expectedCounts);
          const total = [...counts.values()].reduce((a, b) => a + b, 0);
          expect(total).toBe(expectedByPair.size);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("summarizeTuteeBlockAttendance deduplicates per (block, tutee), uses primary-first then session.id asc precedence, is permutation-invariant, and agrees with summarizeBlockAttendance (#1037)", () => {
    type AttStatus = "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
    const statusArb: fc.Arbitrary<AttStatus> = fc.constantFrom(
      "PRESENT",
      "EXCUSED_ABSENT",
      "UNEXCUSED_ABSENT",
    );

    const rowArb = fc.record({
      tuteeId: shortTuteeIdArb,
      status: statusArb,
      blockIdx: fc.integer({ min: 0, max: 5 }),
      isPrimary: fc.boolean(),
      siblingTag: fc.constantFrom("a", "b", "c", "d"),
    });

    fc.assert(
      fc.property(
        fc.array(rowArb, { minLength: 0, maxLength: 24 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 24,
          maxLength: 24,
        }),
        (specs, permKeys) => {
          // Ensure unique (session.id, tuteeId) pairs matching DB primary key
          const seenSessionTutee = new Set<string>();
          const rows: {
            tuteeId: string;
            status: AttStatus;
            session: SessionBlockIdentifier;
          }[] = [];
          for (const spec of specs) {
            const blockId = `blk_${spec.blockIdx}`;
            const sessionId = spec.isPrimary
              ? blockId
              : `${blockId}_sib_${spec.siblingTag}`;
            const pk = `${sessionId}\0${spec.tuteeId}`;
            if (seenSessionTutee.has(pk)) continue;
            seenSessionTutee.add(pk);
            rows.push({
              tuteeId: spec.tuteeId,
              status: spec.status,
              session: { id: sessionId, mergeGroupId: blockId },
            });
          }

          const byTutee = summarizeTuteeBlockAttendance(rows);
          const permutedByTutee = summarizeTuteeBlockAttendance(
            permuteWithKeys(rows, permKeys),
          );
          expect(permutedByTutee).toEqual(byTutee);

          // Per-tutee total equals distinct blocks attended by that tutee
          const expectedBlocksByTutee = new Map<string, Set<string>>();
          for (const row of rows) {
            let set = expectedBlocksByTutee.get(row.tuteeId);
            if (!set) {
              set = new Set<string>();
              expectedBlocksByTutee.set(row.tuteeId, set);
            }
            set.add(sessionBlockKey(row.session));
          }
          expect(byTutee.size).toBe(expectedBlocksByTutee.size);
          for (const [tuteeId, blocks] of expectedBlocksByTutee) {
            const counts = byTutee.get(tuteeId);
            expect(counts).toBeDefined();
            const sum = [...(counts?.values() ?? [])].reduce((a, b) => a + b, 0);
            expect(sum).toBe(blocks.size);
          }

          // Global sum across tutees matches summarizeBlockAttendance
          const globalFromPerTutee = new Map<AttStatus, number>();
          for (const counts of byTutee.values()) {
            for (const [status, count] of counts) {
              globalFromPerTutee.set(
                status,
                (globalFromPerTutee.get(status) ?? 0) + count,
              );
            }
          }
          expect(globalFromPerTutee).toEqual(summarizeBlockAttendance(rows));
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("consolidateStudentSessionBlocks and paginateStudentSessionBlocks conserve blocks, deduplicate subjects, preserve canonical session/status, are permutation-invariant, and partition pages completely (#1037)", () => {
    type AttStatus = "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
    const statusArb: fc.Arbitrary<AttStatus> = fc.constantFrom(
      "PRESENT",
      "EXCUSED_ABSENT",
      "UNEXCUSED_ABSENT",
    );
    const studentBlockSpecArb = fc.record({
      blockIdx: fc.integer({ min: 0, max: 9 }),
      includePrimary: fc.boolean(),
      standalone: fc.boolean(),
      date: minuteTruncatedDateArb,
      primaryStatus: statusArb,
      primarySubject: subjectTokenArb,
      siblings: fc.array(
        fc.record({
          tag: fc.constantFrom("a", "b", "c"),
          status: statusArb,
          subject: subjectTokenArb,
        }),
        { minLength: 0, maxLength: 3 },
      ),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(studentBlockSpecArb, {
          minLength: 0,
          maxLength: 10,
          selector: (b) => b.blockIdx,
        }),
        fc.integer({ min: 1, max: 6 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 40,
          maxLength: 40,
        }),
        (specs, pageSize, permKeys) => {
          const rows: {
            tuteeId: string;
            status: AttStatus;
            session: {
              id: string;
              mergeGroupId: string | null;
              date: Date;
              pairing: { subject: string };
            };
          }[] = [];

          for (const spec of specs) {
            const blockId = `blk_${String(spec.blockIdx).padStart(2, "0")}`;
            if (spec.standalone) {
              rows.push({
                tuteeId: "t1",
                status: spec.primaryStatus,
                session: {
                  id: blockId,
                  mergeGroupId: null,
                  date: spec.date,
                  pairing: { subject: spec.primarySubject },
                },
              });
              continue;
            }
            if (spec.includePrimary || spec.siblings.length === 0) {
              rows.push({
                tuteeId: "t1",
                status: spec.primaryStatus,
                session: {
                  id: blockId,
                  mergeGroupId: blockId,
                  date: spec.date,
                  pairing: { subject: spec.primarySubject },
                },
              });
            }
            const seenTags = new Set<string>();
            for (const sib of spec.siblings) {
              if (seenTags.has(sib.tag)) continue;
              seenTags.add(sib.tag);
              rows.push({
                tuteeId: "t1",
                status: sib.status,
                session: {
                  id: `${blockId}_sib_${sib.tag}`,
                  mergeGroupId: blockId,
                  date: spec.date,
                  pairing: { subject: sib.subject },
                },
              });
            }
          }

          const consolidated = consolidateStudentSessionBlocks(rows);
          const permuted = consolidateStudentSessionBlocks(
            permuteWithKeys(rows, permKeys),
          );
          expect(permuted).toEqual(consolidated);

          const expectedKeys = new Set(rows.map((r) => sessionBlockKey(r.session)));
          expect(consolidated.length).toBe(expectedKeys.size);

          for (const block of consolidated) {
            const members = rows.filter(
              (r) => sessionBlockKey(r.session) === block.blockKey,
            );
            const expectedSubjects = sortedUniqueStrings(
              members.map((m) => m.session.pairing.subject),
            );
            const actualSubjects = block.session.pairing.subject.split(" + ");
            expect(new Set(actualSubjects).size).toBe(actualSubjects.length);
            expect(sortedUniqueStrings(actualSubjects)).toEqual(expectedSubjects);
            expect(block.sessionIds[0]).toBe(block.session.id);
            expect(sortedUniqueStrings(block.sessionIds)).toEqual(
              sortedUniqueStrings(members.map((m) => m.session.id)),
            );
          }

          // Paginating covers every block exactly once with full non-final pages
          const collected: typeof consolidated = [];
          let page = 0;
          let more = true;
          while (more) {
            const res = paginateStudentSessionBlocks(rows, page, pageSize);
            collected.push(...res.sessions);
            more = res.sessionsMore;
            if (more) {
              expect(res.sessions.length).toBe(pageSize);
            }
            page++;
            expect(page).toBeLessThanOrEqual(consolidated.length + 2);
          }
          expect(collected).toEqual(consolidated);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("selectBlockFeedback ignores unrelated sessions, resolves sibling feedback, prefers newest updatedAt then canonical sessionId then id asc, and is permutation-invariant (#1037)", () => {
    const feedbackRowArb = fc.record({
      id: safeIdArb(2, 8),
      sessionId: fc.constantFrom("s_primary", "s_sib_a", "s_sib_b", "s_other"),
      updatedAt: minuteTruncatedDateArb,
      rating: fc.integer({ min: 1, max: 5 }),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(feedbackRowArb, {
          minLength: 0,
          maxLength: 10,
          selector: (f) => f.id,
        }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 12,
          maxLength: 12,
        }),
        (feedbackRows, permKeys) => {
          const blockSessionIds = ["s_primary", "s_sib_a", "s_sib_b"];
          const selected = selectBlockFeedback(
            "s_primary",
            blockSessionIds,
            feedbackRows,
          );
          const permutedSelected = selectBlockFeedback(
            "s_primary",
            blockSessionIds,
            permuteWithKeys(feedbackRows, permKeys),
          );
          expect(permutedSelected).toEqual(selected);

          const matching = feedbackRows.filter((f) =>
            blockSessionIds.includes(f.sessionId),
          );
          if (matching.length === 0) {
            expect(selected).toBeNull();
          } else {
            expect(selected).not.toBeNull();
            const maxTime = Math.max(...matching.map((m) => m.updatedAt.getTime()));
            expect(selected!.updatedAt.getTime()).toBe(maxTime);
            const tied = matching.filter((m) => m.updatedAt.getTime() === maxTime);
            const canonicalTied = tied.filter((m) => m.sessionId === "s_primary");
            if (canonicalTied.length > 0) {
              expect(selected!.sessionId).toBe("s_primary");
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 2. Reusable pairing groups & interactive combine selection (635700737 / #450)
// ============================================================================
describe("2. Reusable pairing groups & interactive combine selection (635700737 / #450)", () => {
  const eligibilityPairingArb: fc.Arbitrary<EligibilityPairing> = fc.record({
    id: safeIdArb(2, 8),
    subject: fc.constantFrom("Math", "Physics", "English"),
    tutees: fc
      .uniqueArray(fc.constantFrom("s1", "s2", "s3"), {
        minLength: 0,
        maxLength: 3,
      })
      .map((ids) => ids.map((tuteeId) => ({ tuteeId }))),
  });

  it("pairingGroupEligibility matches exact Cartesian coverage, reason precedence, and permutation invariance", () => {
    fc.assert(
      fc.property(
        fc.array(eligibilityPairingArb, { minLength: 0, maxLength: 8 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 8, maxLength: 8 }),
        (pairings, permKeys) => {
          const res = pairingGroupEligibility(pairings);
          const permRes = pairingGroupEligibility(
            permuteWithKeys(pairings, permKeys),
          );

          // Permutation invariance
          expect(permRes.eligible).toBe(res.eligible);
          expect(permRes.reason).toBe(res.reason);
          expect(permRes.missing).toEqual(res.missing);
          expect(sortedUniqueStrings(permRes.emptyPairingIds)).toEqual(
            sortedUniqueStrings(res.emptyPairingIds),
          );

          // Reference Cartesian product calculation
          const subjects = new Set(pairings.map((p) => p.subject));
          const tutees = new Set(
            pairings.flatMap((p) => p.tutees.map((t) => t.tuteeId)),
          );
          const covered = new Set(
            pairings.flatMap((p) =>
              p.tutees.map((t) => `${t.tuteeId}\0${p.subject}`),
            ),
          );
          const hasEmpty = pairings.some((p) => p.tutees.length === 0);
          let completeCartesian = true;
          for (const t of tutees) {
            for (const s of subjects) {
              if (!covered.has(`${t}\0${s}`)) {
                completeCartesian = false;
              }
            }
          }

          // Reason precedence: size > emptyRoster > incompleteCoverage
          if (pairings.length < 2 || pairings.length > 6) {
            expect(res.eligible).toBe(false);
            expect(res.reason).toBe("size");
          } else if (hasEmpty) {
            expect(res.eligible).toBe(false);
            expect(res.reason).toBe("emptyRoster");
          } else if (!completeCartesian) {
            expect(res.eligible).toBe(false);
            expect(res.reason).toBe("incompleteCoverage");
          } else {
            expect(res.eligible).toBe(true);
            expect(res.reason).toBeNull();
            expect(res.missing).toEqual([]);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("pairingGroupEligibility is strictly sensitive to subject case and surrounding whitespace", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("Math", "Physics", "Biology", "Chemistry"),
        fc.constantFrom("case", "leadingSpace", "trailingSpace"),
        (subject, mutation) => {
          const mutated =
            mutation === "case"
              ? subject.toLowerCase()
              : mutation === "leadingSpace"
                ? ` ${subject}`
                : `${subject} `;
          // Two distinct students splitting one subject: exact match is eligible, mutated is incompleteCoverage
          const exactPairings: EligibilityPairing[] = [
            { id: "p1", subject, tutees: [{ tuteeId: "s1" }] },
            { id: "p2", subject, tutees: [{ tuteeId: "s2" }] },
          ];
          const mutatedPairings: EligibilityPairing[] = [
            { id: "p1", subject, tutees: [{ tuteeId: "s1" }] },
            { id: "p2", subject: mutated, tutees: [{ tuteeId: "s2" }] },
          ];
          expect(pairingGroupEligibility(exactPairings).eligible).toBe(true);
          const mutatedRes = pairingGroupEligibility(mutatedPairings);
          expect(mutatedRes.eligible).toBe(false);
          expect(mutatedRes.reason).toBe("incompleteCoverage");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("pairingEntries partitions every pairing once and flags needsRepair on invalid size, coverage, or schedule drift", () => {
    const groupablePairingArb: fc.Arbitrary<GroupablePairing[]> = fc
      .uniqueArray(safeIdArb(2, 10), { minLength: 0, maxLength: 10 })
      .chain((ids) =>
        fc.tuple(
          ...ids.map((id) =>
            fc.record({
              id: fc.constant(id),
              groupId: fc.constantFrom(null, "g1", "g2"),
              scheduleConfirmed: fc.boolean(),
              dayOfWeek: fc.constantFrom(1, 2),
              startMin: fc.constantFrom(540, 600),
              endMin: fc.constantFrom(585, 645),
              roomId: fc.constantFrom(null, "r1"),
              timeSlotId: fc.constantFrom(null, "slot1"),
              subject: fc.constantFrom("Math", "Physics"),
              tutees: fc
                .uniqueArray(fc.constantFrom("s1", "s2"), {
                  minLength: 0,
                  maxLength: 2,
                })
                .map((ts) => ts.map((tuteeId) => ({ tuteeId }))),
            }),
          ),
        ),
      );

    fc.assert(
      fc.property(groupablePairingArb, (pairings) => {
        const entries = pairingEntries(pairings);

        // Exact partition: every input pairing appears in exactly one entry
        const flattenedIds = entries.flatMap((e) => e.pairings.map((p) => p.id));
        expect(flattenedIds.length).toBe(pairings.length);
        expect(sortedUniqueStrings(flattenedIds)).toEqual(
          sortedUniqueStrings(pairings.map((p) => p.id)),
        );

        for (const entry of entries) {
          expect(entry.pairings[0]?.id).toBe(entry.primary.id);
          if (entry.groupId === null) {
            expect(entry.pairings.length).toBe(1);
            expect(entry.groupStatus).toBeNull();
            expect(entry.groupEligibility).toBeNull();
          } else {
            const members = entry.pairings;
            const elig = pairingGroupEligibility(
              members.map((m) => ({
                id: m.id,
                subject: m.subject ?? "",
                tutees: (m.tutees ?? []) as readonly { tuteeId: string }[],
              })),
            );
            const awaiting = members.every(
              (m) => !m.scheduleConfirmed && !m.timeSlotId,
            );
            const primary = entry.primary;
            const scheduled = members.every(
              (m) =>
                m.scheduleConfirmed &&
                m.dayOfWeek === primary.dayOfWeek &&
                m.startMin === primary.startMin &&
                m.endMin === primary.endMin &&
                (m.roomId ?? null) === (primary.roomId ?? null) &&
                (m.timeSlotId ?? null) === (primary.timeSlotId ?? null),
            );
            const expectedStatus =
              members.length < 2 ||
              members.length > 6 ||
              !elig.eligible ||
              (!awaiting && !scheduled)
                ? "needsRepair"
                : awaiting
                  ? "awaiting"
                  : "scheduled";
            expect(entry.groupStatus).toBe(expectedStatus);
          }
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolveCombineAddition, resolveCombineRemoval, and combineSelectionOptions maintain assignment cap, eligibility soundness, and option consistency", () => {
    const selectableEntriesArb: fc.Arbitrary<CombineSelectableEntry[]> = fc
      .integer({ min: 1, max: 7 })
      .chain((count) =>
        fc.tuple(
          ...Array.from({ length: count }, (_, idx) =>
            fc.record({
              id: fc.constant(`e${idx}`),
              selectable: fc.boolean(),
              pairings: fc
                .array(
                  fc.record({
                    subject: fc.constantFrom("Math", "Physics", "English"),
                    tutees: fc
                      .uniqueArray(fc.constantFrom("s1", "s2", "s3"), {
                        minLength: 1,
                        maxLength: 2,
                      })
                      .map((ts) => ts.map((tuteeId) => ({ tuteeId }))),
                  }),
                  { minLength: 1, maxLength: 2 },
                )
                .map((rows) =>
                  rows.map((row, pIdx) => ({ ...row, id: `p${idx}_${pIdx}` })),
                ),
            }),
          ),
        ),
      );

    fc.assert(
      fc.property(
        selectableEntriesArb,
        fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 0, maxLength: 3 }),
        (entries, stepIndices) => {
          const byId = new Map(entries.map((e) => [e.id, e]));
          let selected: string[] = [];

          // Step through valid additions and verify every invariant at every step
          for (const rawIdx of stepIndices) {
            const candidate = entries[rawIdx % entries.length];
            if (!candidate) continue;

            const options = combineSelectionOptions(entries, selected);
            for (const entry of entries) {
              const opt = options.get(entry.id);
              expect(opt).toBeDefined();
              if (!opt) continue;
              if (!entry.selectable) {
                expect(opt.enabled).toBe(false);
                expect(opt.autoSelectedIds).toEqual([]);
              } else if (selected.includes(entry.id)) {
                expect(opt.enabled).toBe(true);
                expect(opt.autoSelectedIds).toEqual([]);
              } else {
                const addRes = resolveCombineAddition(entries, selected, entry.id);
                expect(opt.enabled).toBe(addRes !== null);
                expect(opt.autoSelectedIds).toEqual(addRes?.autoSelectedIds ?? []);
              }
            }

            const addition = resolveCombineAddition(entries, selected, candidate.id);
            if (addition) {
              const nextEntries = addition.nextSelectedIds
                .map((id) => byId.get(id))
                .filter((e): e is CombineSelectableEntry => e !== undefined);
              expect(nextEntries.length).toBe(addition.nextSelectedIds.length);
              expect(new Set(addition.nextSelectedIds).size).toBe(
                addition.nextSelectedIds.length,
              );
              const totalAssignments = nextEntries.reduce(
                (sum, e) => sum + e.pairings.length,
                0,
              );
              expect(totalAssignments).toBeLessThanOrEqual(
                MAX_COMBINED_ASSIGNMENTS,
              );
              if (nextEntries.length >= 2) {
                const flat = nextEntries.flatMap((e) => e.pairings);
                expect(pairingGroupEligibility(flat).eligible).toBe(true);
              }
              selected = addition.nextSelectedIds;
            }
          }

          // Verify removal soundness for every currently selected ID
          for (const removeId of selected) {
            const removal = resolveCombineRemoval(entries, selected, removeId);
            expect(removal.nextSelectedIds).not.toContain(removeId);
            const keptSet = new Set(removal.nextSelectedIds);
            const autoRemovedSet = new Set(removal.autoRemovedIds);
            for (const id of removal.autoRemovedIds) {
              expect(keptSet.has(id)).toBe(false);
            }
            const remainingSelectable = selected.filter(
              (id) => id !== removeId && byId.get(id)?.selectable,
            );
            expect(
              sortedUniqueStrings([...keptSet, ...autoRemovedSet]),
            ).toEqual(sortedUniqueStrings(remainingSelectable));

            if (removal.nextSelectedIds.length >= 2) {
              const flat = removal.nextSelectedIds.flatMap(
                (id) => byId.get(id)?.pairings ?? [],
              );
              expect(pairingGroupEligibility(flat).eligible).toBe(true);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 3. Planned weekly interval overlap, conflict scoping & room-unit schedule (635700737, ce0f05e3a)
// ============================================================================
describe("3. Planned weekly interval overlap, conflict scoping & room-unit schedule (635700737, ce0f05e3a)", () => {
  it("plannedIntervalsOverlap is symmetric, reflexive on non-empty intervals, non-overlapping on adjacent endpoints, and non-overlapping across days", () => {
    fc.assert(
      fc.property(validIntervalArb, validIntervalArb, (a, b) => {
        expect(plannedIntervalsOverlap(a, b)).toBe(plannedIntervalsOverlap(b, a));
        expect(plannedIntervalsOverlap(a, a)).toBe(true);
        if (a.dayOfWeek !== b.dayOfWeek) {
          expect(plannedIntervalsOverlap(a, b)).toBe(false);
        }
        // Adjacency check on same day
        if (a.endMin < 1440) {
          const adjacent: PlannedInterval = {
            dayOfWeek: a.dayOfWeek,
            startMin: a.endMin,
            endMin: Math.min(1440, a.endMin + 45),
          };
          expect(plannedIntervalsOverlap(a, adjacent)).toBe(false);
          expect(plannedIntervalsOverlap(adjacent, a)).toBe(false);
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("findTutorScheduleConflict enforces confirmation, exclusion, tutor, and term scoping", () => {
    const candidateArb: fc.Arbitrary<TutorPlannedSchedule> = fc.record({
      dayOfWeek: weekdayArb,
      startMin: fc.integer({ min: 0, max: 1380 }),
      endMin: fc.integer({ min: 15, max: 60 }),
      termId: fc.constantFrom("term1", "term2"),
      tutorId: fc.constantFrom("tutor1", "tutor2"),
      scheduleConfirmed: fc.boolean(),
    }).map((r) => ({ ...r, endMin: Math.min(1440, r.startMin + r.endMin) }));

    const bookingArb: fc.Arbitrary<TutorPlannedBooking> = fc
      .tuple(safeIdArb(2, 10), candidateArb)
      .map(([id, s]) => ({ ...s, id }));

    fc.assert(
      fc.property(
        candidateArb,
        fc.array(bookingArb, { minLength: 0, maxLength: 10 }),
        fc.array(safeIdArb(2, 10), { minLength: 0, maxLength: 4 }),
        (candidate, bookings, extraExcludes) => {
          const excludeIds = [
            ...extraExcludes,
            ...bookings.filter((_, i) => i % 3 === 0).map((b) => b.id),
          ];
          const conflict = findTutorScheduleConflict(
            candidate,
            bookings,
            excludeIds,
          );
          const excludeSet = new Set(excludeIds);

          if (!candidate.scheduleConfirmed) {
            expect(conflict).toBeUndefined();
            return;
          }

          const expected = bookings.find(
            (b) =>
              b.scheduleConfirmed &&
              !excludeSet.has(b.id) &&
              b.tutorId === candidate.tutorId &&
              b.termId === candidate.termId &&
              plannedIntervalsOverlap(candidate, b),
          );
          expect(conflict).toEqual(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("roomUnitSchedule never leaks roomId and deduplicates tuteeIds across members", () => {
    const memberArb: fc.Arbitrary<RoomUnitMember> = fc.record({
      id: safeIdArb(2, 10),
      subject: subjectTokenArb,
      dayOfWeek: weekdayArb,
      startMin: fc.integer({ min: 480, max: 1000 }),
      endMin: fc.integer({ min: 1001, max: 1200 }),
      createdAt: boundedDateArb,
      tutorId: fc.constant("tutor-1"),
      termId: fc.constant("term-1"),
      roomId: fc.option(safeIdArb(2, 10), { nil: null }),
      timeSlotId: fc.option(safeIdArb(2, 10), { nil: null }),
      roomMode: roomModeArb,
      roomNeedsAssignment: fc.boolean(),
      roomVersion: fc.integer({ min: 0, max: 50 }),
      roomShortageKey: fc.option(safeIdArb(2, 12), { nil: null }),
      groupId: fc.option(fc.constant("grp-1"), { nil: null }),
      scheduleConfirmed: fc.boolean(),
      scheduleEffectiveFrom: fc.option(isoDateKeyArb, { nil: null }),
      tutees: fc.array(
        fc.record({
          tuteeId: shortTuteeIdArb,
          tutee: fc.record({
            status: fc.constantFrom<"ACTIVE" | "INACTIVE">("ACTIVE", "INACTIVE"),
          }),
        }),
        { minLength: 0, maxLength: 5 },
      ),
      term: fc.record({ active: fc.boolean() }),
      group: fc.option(fc.record({ primaryPairingId: safeIdArb(2, 10) }), {
        nil: null,
      }),
    });

    fc.assert(
      fc.property(
        fc.array(memberArb, { minLength: 1, maxLength: 5 }),
        (members) => {
          const schedule = roomUnitSchedule(members);
          const primary = members[0];
          expect(primary).toBeDefined();
          if (!primary) return;

          // Never leaks roomId into AllocationSchedule
          expect("roomId" in schedule).toBe(false);
          expect(Object.hasOwn(schedule, "roomId")).toBe(false);

          // Deduplicates tuteeIds across all members
          const expectedTutees = sortedUniqueStrings(
            members.flatMap((m) => m.tutees.map((t) => t.tuteeId)),
          );
          expect(new Set(schedule.tuteeIds).size).toBe(schedule.tuteeIds.length);
          expect(sortedUniqueStrings(schedule.tuteeIds)).toEqual(expectedTutees);
          expect(schedule.excludePairingIds).toEqual(members.map((m) => m.id));
          expect(schedule.id).toBe(primary.id);
          expect(schedule.effectiveFrom).toBe(primary.scheduleEffectiveFrom);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("assertRoomVersion throws TRPCError CONFLICT iff expected is defined and mismatches roomVersion", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100 }),
        fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
        roomModeArb,
        (roomVersion, expected, roomMode) => {
          const current = {
            roomId: null,
            roomMode,
            roomNeedsAssignment: false,
            roomShortageKey: null,
            roomVersion,
          };
          if (expected === undefined || expected === roomVersion) {
            expect(() => assertRoomVersion(current, expected)).not.toThrow();
          } else {
            let caught: unknown;
            try {
              assertRoomVersion(current, expected);
            } catch (err) {
              caught = err;
            }
            expect(caught).toBeInstanceOf(TRPCError);
            expect((caught as TRPCError).code).toBe("CONFLICT");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isOrdinaryRegularCohort holds iff plan.kind is REGULAR, unrescheduled, unmoved date, and has source assignments", () => {
    const cohortArb: fc.Arbitrary<OrdinaryCohortCandidate> = fc.record({
      id: safeIdArb(2, 10),
      planId: safeIdArb(2, 10),
      date: fc.constantFrom("2025-05-05", "2025-05-06"),
      startMin: fc.integer({ min: 480, max: 1000 }),
      roomId: fc.option(safeIdArb(2, 8), { nil: null }),
      rescheduled: fc.option(fc.boolean(), { nil: undefined }),
      plan: fc.record({
        kind: fc.option(fc.constantFrom("REGULAR", "EXTRA", "MAKEUP"), {
          nil: undefined,
        }),
        termId: fc.constant("term-1"),
        tutorId: fc.option(fc.constant("tutor-1"), { nil: undefined }),
        originalDate: fc.constantFrom("2025-05-05", "2025-05-06"),
        assignments: fc.array(fc.record({ pairingId: safeIdArb(2, 8) }), {
          minLength: 0,
          maxLength: 3,
        }),
      }),
      participants: fc.array(
        fc.record({ scheduleOverride: fc.option(fc.boolean(), { nil: undefined }) }),
        { minLength: 0, maxLength: 3 },
      ),
    });

    fc.assert(
      fc.property(cohortArb, (cohort) => {
        const expected =
          cohort.plan.kind === "REGULAR" &&
          !cohort.rescheduled &&
          cohort.date === cohort.plan.originalDate &&
          cohort.plan.assignments.length > 0;
        expect(isOrdinaryRegularCohort(cohort)).toBe(expected);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 4. Room ranking, allowed time slots, legacy room IDs & room blocks (3aeb58793, 4b1f127f5, 60a8bd6ff, 55c598b23 / #67)
// ============================================================================
describe("4. Room ranking, allowed time slots, legacy room IDs & room blocks (3aeb58793, 4b1f127f5, 60a8bd6ff, 55c598b23 / #67)", () => {
  const uniqueCandidatesArb: fc.Arbitrary<RoomCandidate[]> = fc
    .uniqueArray(safeIdArb(2, 10), { minLength: 0, maxLength: 10 })
    .chain((ids) =>
      fc.tuple(
        ...ids.map((id) =>
          fc.record({
            id: fc.constant(id),
            familiarParticipants: fc.integer({ min: 0, max: 6 }),
            familiarTutor: fc.boolean(),
            occupiedMinutes: fc.integer({ min: 0, max: 600 }),
          }),
        ),
      ),
    );

  it("rankRoomCandidates is permutation-invariant, total-ordered, idempotent, and non-mutating", () => {
    fc.assert(
      fc.property(
        uniqueCandidatesArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 10, maxLength: 10 }),
        (candidates, permKeys) => {
          const snapshot = candidates.map((c) => ({ ...c }));
          const ranked = rankRoomCandidates(candidates);

          // Non-mutation
          expect(candidates).toEqual(snapshot);

          // Idempotence
          expect(rankRoomCandidates(ranked)).toEqual(ranked);

          // Permutation invariance
          const permuted = permuteWithKeys(candidates, permKeys);
          expect(rankRoomCandidates(permuted)).toEqual(ranked);

          // Total order check: familiarParticipants desc, familiarTutor desc, occupiedMinutes asc, id asc
          for (let i = 1; i < ranked.length; i++) {
            const prev = ranked[i - 1];
            const curr = ranked[i];
            if (!prev || !curr) continue;
            const cmp =
              curr.familiarParticipants - prev.familiarParticipants ||
              Number(curr.familiarTutor) - Number(prev.familiarTutor) ||
              prev.occupiedMinutes - curr.occupiedMinutes ||
              (prev.id < curr.id ? -1 : prev.id > curr.id ? 1 : 0);
            expect(cmp).toBeLessThanOrEqual(0);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isScheduleAllowedByRoom handles unrestricted rooms, empty allowlists, explicit inactive timeSlotId, and strict active enclosure", () => {
    fc.assert(
      fc.property(
        weekdayArb,
        fc.integer({ min: 60, max: 1200 }),
        fc.integer({ min: 30, max: 180 }),
        safeIdArb(3, 10),
        (dayOfWeek, slotStart, slotDuration, slotId) => {
          const slotEnd = slotStart + slotDuration;
          const schedule = {
            timeSlotId: null as string | null,
            dayOfWeek,
            startMin: slotStart,
            endMin: slotEnd,
          };

          // Unrestricted always passes, even with empty allowlist
          expect(
            isScheduleAllowedByRoom(
              { restrictToAllowedSlots: false, allowedSlots: [] },
              schedule,
            ),
          ).toBe(true);

          // Restricted with empty allowlist always rejects
          expect(
            isScheduleAllowedByRoom(
              { restrictToAllowedSlots: true, allowedSlots: [] },
              { ...schedule, timeSlotId: slotId },
            ),
          ).toBe(false);

          // Explicit timeSlotId matches even an inactive slot on a different day/time
          const inactiveEntry = {
            slotId,
            slot: {
              active: false,
              dayOfWeek: (dayOfWeek % 7) + 1,
              startMin: 0,
              endMin: 15,
            },
          };
          expect(
            isScheduleAllowedByRoom(
              { restrictToAllowedSlots: true, allowedSlots: [inactiveEntry] },
              { ...schedule, timeSlotId: slotId },
            ),
          ).toBe(true);
          expect(
            isScheduleAllowedByRoom(
              {
                restrictToAllowedSlots: true,
                allowedSlots: [
                  {
                    slotId,
                    slot: { active: false, dayOfWeek, startMin: slotStart, endMin: slotEnd },
                  },
                ],
              },
              schedule,
            ),
          ).toBe(false);

          // Active slot enclosure vs 1-minute partial overhang rejection
          const activeRoom = {
            restrictToAllowedSlots: true,
            allowedSlots: [
              {
                slotId,
                slot: { active: true, dayOfWeek, startMin: slotStart, endMin: slotEnd },
              },
            ],
          };
          expect(isScheduleAllowedByRoom(activeRoom, schedule)).toBe(true);
          expect(
            isScheduleAllowedByRoom(activeRoom, {
              ...schedule,
              startMin: slotStart - 1,
            }),
          ).toBe(false);
          expect(
            isScheduleAllowedByRoom(activeRoom, {
              ...schedule,
              endMin: slotEnd + 1,
            }),
          ).toBe(false);
          expect(
            isScheduleAllowedByRoom(activeRoom, {
              ...schedule,
              dayOfWeek: (dayOfWeek % 7) + 1,
            }),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("roomReference and roomOrderInput accept opaque legacy IDs and reject empty or duplicate IDs", () => {
    const legacyIdArb = fc.string({
      unit: fc.constantFrom(
        ..."abcXYZ012-_/.:roomRoom ".split(""),
      ),
      minLength: 1,
      maxLength: 24,
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(legacyIdArb, { minLength: 1, maxLength: 10 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 10, maxLength: 10 }),
        (ids, permKeys) => {
          for (const id of ids) {
            expect(roomReference.safeParse(id).success).toBe(true);
          }
          expect(roomReference.safeParse("").success).toBe(false);

          const reordered = permuteWithKeys(ids, permKeys);
          expect(
            roomOrderInput.safeParse({ ids: reordered, expectedIds: ids }).success,
          ).toBe(true);

          // Duplicate rejection in ids and expectedIds
          const first = ids[0];
          if (first !== undefined) {
            expect(
              roomOrderInput.safeParse({
                ids: [...ids, first],
                expectedIds: ids,
              }).success,
            ).toBe(false);
            expect(
              roomOrderInput.safeParse({
                ids,
                expectedIds: [...ids, first],
              }).success,
            ).toBe(false);
          }

          // Strict mode rejects unknown keys
          expect(
            roomOrderInput.safeParse({
              ids,
              expectedIds: ids,
              extra: true,
            }).success,
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("createRoomBlockSchema and batchCreateRoomBlocksSchema enforce strict interval ordering and deduplication", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        weekdayArb,
        fc.integer({ min: 0, max: 1439 }),
        fc.integer({ min: 1, max: 1440 }),
        fc.uniqueArray(safeIdArb(1, 12), { minLength: 1, maxLength: 5 }),
        fc.uniqueArray(weekdayArb, { minLength: 1, maxLength: 7 }),
        (roomId, dayOfWeek, startMin, endMin, roomIds, daysOfWeek) => {
          const single = createRoomBlockSchema.safeParse({
            roomId,
            dayOfWeek,
            startMin,
            endMin,
          });
          expect(single.success).toBe(endMin > startMin);

          const batch = batchCreateRoomBlocksSchema.safeParse({
            roomIds,
            daysOfWeek,
            startMin,
            endMin,
          });
          expect(batch.success).toBe(endMin > startMin);

          if (endMin > startMin) {
            const firstRoom = roomIds[0];
            const firstDay = daysOfWeek[0];
            if (firstRoom !== undefined) {
              expect(
                batchCreateRoomBlocksSchema.safeParse({
                  roomIds: [...roomIds, firstRoom],
                  daysOfWeek,
                  startMin,
                  endMin,
                }).success,
              ).toBe(false);
            }
            if (firstDay !== undefined) {
              expect(
                batchCreateRoomBlocksSchema.safeParse({
                  roomIds,
                  daysOfWeek: [...daysOfWeek, firstDay],
                  startMin,
                  endMin,
                }).success,
              ).toBe(false);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 5. Program wall-clock time, DST, planned session windows, cutoffs & refresh boundary (1ac5b71ed, 0ccc3f0c2, fc73b461b, 360ec550d)
// ============================================================================
describe("5. Program wall-clock time, DST, planned session windows, cutoffs & refresh boundary (1ac5b71ed, 0ccc3f0c2, fc73b461b, 360ec550d)", () => {
  it("isProgramTimeZone accepts IANA zones and rejects ambiguous abbreviations or invalid names", () => {
    for (const tz of IANA_TIME_ZONES) {
      expect(isProgramTimeZone(tz)).toBe(true);
    }
    fc.assert(
      fc.property(
        fc.constantFrom("EST", "PST", "CST", "GMT", "UTC+8", "Mars/Olympus", ""),
        (invalidTz) => {
          expect(isProgramTimeZone(invalidTz)).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("keeps stored term civil dates aligned with lessons on the same local date (#1488)", () => {
    fc.assert(
      fc.property(isoDateKeyArb, ianaTimeZoneArb, (day, timeZone) => {
        const termBound = new Date(`${day}T00:00:00Z`);
        const lesson = parseProgramDateTime(`${day}T15:00`, timeZone);
        expect(storedCalendarDateKey(termBound)).toBe(
          programDateKey(lesson, timeZone),
        );
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("programDateTimeInput and parseProgramDateTime round-trip cleanly and createProgramDateTimeParser returns fresh Date instances with exact parity", () => {
    fc.assert(
      fc.property(minuteTruncatedDateArb, ianaTimeZoneArb, (date, timeZone) => {
        const wall = programDateTimeInput(date, timeZone);
        const parser = createProgramDateTimeParser();
        let direct: Date | null = null;
        let directError: unknown = null;
        try {
          direct = parseProgramDateTime(wall, timeZone);
        } catch (err) {
          directError = err;
        }

        if (direct !== null) {
          expect(direct.getTime()).toBe(date.getTime());
          expect(programDateTimeInput(direct, timeZone)).toBe(wall);

          const cached1 = parser(wall, timeZone);
          const cached2 = parser(wall, timeZone);
          expect(cached1.getTime()).toBe(direct.getTime());
          expect(cached2.getTime()).toBe(direct.getTime());
          expect(cached1).not.toBe(cached2);

          // Mutating a returned Date never poisons the parser cache
          cached1.setTime(0);
          expect(parser(wall, timeZone).getTime()).toBe(direct.getTime());
        } else {
          // Only legitimate failure from a real instant is an ambiguous fall-back hour
          expect(directError).toBeInstanceOf(Error);
          expect((directError as Error).message).toContain("occurs twice");
          expect(() => parser(wall, timeZone)).toThrow();
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("programDayStart and programDayEnd partition consecutive calendar days contiguously across DST and reject invalid calendar dates", () => {
    fc.assert(
      fc.property(isoDateKeyArb, ianaTimeZoneArb, (dateKey, timeZone) => {
        const start = programDayStart(dateKey, timeZone);
        const end = programDayEnd(dateKey, timeZone);
        const nextDate = addPlanningDays(dateKey, 1);
        const nextStart = programDayStart(nextDate, timeZone);

        expect(end.getTime() + 1).toBe(nextStart.getTime());
        expect(programDateKey(start, timeZone)).toBe(dateKey);
        expect(programDateKey(end, timeZone)).toBe(dateKey);
        expect(programDateKey(new Date(start.getTime() - 1), timeZone)).toBe(
          addPlanningDays(dateKey, -1),
        );
        const dayMs = nextStart.getTime() - start.getTime();
        expect(dayMs).toBeGreaterThanOrEqual(22 * 3_600_000);
        expect(dayMs).toBeLessThanOrEqual(26 * 3_600_000);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Invalid calendar dates must throw instead of rolling over (issue #1164 / #1190)
    const nonLeapYearArb = fc
      .integer({ min: 2020, max: 2035 })
      .filter((y) => y % 4 !== 0 || (y % 100 === 0 && y % 400 !== 0));
    const invalidDateKeyArb = fc.oneof(
      nonLeapYearArb.map((y) => `${y}-02-29`),
      fc
        .tuple(fc.integer({ min: 2020, max: 2035 }), fc.constantFrom(30, 31))
        .map(([y, d]) => `${y}-02-${String(d).padStart(2, "0")}`),
      fc
        .tuple(
          fc.integer({ min: 2020, max: 2035 }),
          fc.constantFrom("04", "06", "09", "11"),
        )
        .map(([y, m]) => `${y}-${m}-31`),
      fc
        .tuple(
          fc.integer({ min: 2020, max: 2035 }),
          fc.constantFrom("00", "13", "99"),
          fc.integer({ min: 1, max: 28 }),
        )
        .map(([y, m, d]) => `${y}-${m}-${String(d).padStart(2, "0")}`),
      fc
        .tuple(
          fc.integer({ min: 2020, max: 2035 }),
          fc.integer({ min: 1, max: 12 }),
          fc.constantFrom("00", "32"),
        )
        .map(([y, m, d]) => `${y}-${String(m).padStart(2, "0")}-${d}`),
      fc.constantFrom(
        "2026-2-01",
        "2026-02-1",
        "not-a-date",
        "",
        "2026-02-31T00:00",
      ),
    );

    fc.assert(
      fc.property(invalidDateKeyArb, ianaTimeZoneArb, (badDateKey, timeZone) => {
        expect(() => programDayEnd(badDateKey, timeZone)).toThrow();
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("minToHm/hmToMin form a bijection on 0..1440 and formatWeekday validates 1..7", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1440 }), (min) => {
        const hm = minToHm(min);
        expect(hm).toMatch(/^\d{2}:\d{2}$/);
        expect(hmToMin(hm)).toBe(min);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: -5, max: 12 }),
        fc.constantFrom("en", "zh", "en-US"),
        (day, locale) => {
          const label = formatWeekday(day, locale);
          if (day >= 1 && day <= 7) {
            expect(label.length).toBeGreaterThan(0);
          } else {
            expect(label).toBe("");
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
    expect(formatWeekday(1.5, "en")).toBe("");
    expect(new Set([1, 2, 3, 4, 5, 6, 7].map((d) => formatWeekday(d, "en"))).size).toBe(7);
  });

  it("addPlanningDays is invertible and additive; plannedWindow enforces 45 elapsed minutes and clears roomId when online", () => {
    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.integer({ min: -400, max: 400 }),
        fc.integer({ min: -400, max: 400 }),
        (date, a, b) => {
          expect(addPlanningDays(addPlanningDays(date, a), -a)).toBe(date);
          expect(addPlanningDays(addPlanningDays(date, a), b)).toBe(
            addPlanningDays(date, a + b),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.integer({ min: 0, max: 1395 }),
        fc.boolean(),
        fc.option(safeIdArb(2, 12), { nil: null }),
        nonDstZoneArb,
        (date, startMin, online, roomId, timeZone) => {
          const w = plannedWindow({ date, startMin, online, roomId }, timeZone);
          expect(w.endMin).toBe(startMin + PLANNED_SESSION_MINUTES);
          expect(w.endsAt.getTime() - w.startsAt.getTime()).toBe(
            PLANNED_SESSION_MINUTES * 60_000,
          );
          if (online) {
            expect(w.roomId).toBeNull();
          } else {
            expect(w.roomId).toBe(roomId);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // DST transition window where 45 clock minutes != 45 elapsed minutes must throw
    expect(() =>
      plannedWindow(
        { date: "2025-03-09", startMin: 90, online: false, roomId: null },
        "America/New_York",
      ),
    ).toThrow();
  });

  it("planningWeeks aligns on Monday with Sunday +20d prepareEnd; weekCutoffDate and nextRecurringEffectiveDate preserve cutoff and monotonicity invariants", () => {
    fc.assert(
      fc.property(boundedDateArb, ianaTimeZoneArb, (now, timeZone) => {
        const weeks = planningWeeks(now, timeZone);
        const startDow = new Date(`${weeks.start}T00:00:00Z`).getUTCDay();
        const todayDow = new Date(`${weeks.today}T00:00:00Z`).getUTCDay();
        expect(startDow).toBe(1); // Monday
        expect(weeks.today >= weeks.start).toBe(true);
        expect(weeks.today <= addPlanningDays(weeks.start, 6)).toBe(true);
        expect(weeks.end).toBe(addPlanningDays(weeks.start, 13));
        expect(weeks.prepareEnd).toBe(
          addPlanningDays(weeks.start, todayDow === 0 ? 20 : 13),
        );
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        mondayDateKeyArb,
        fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean()),
        (monday, openFlags) => {
          const overrides: SchoolCalendarOverride[] = openFlags.map(
            (isSchoolDay, offset) => ({
              date: addPlanningDays(monday, offset),
              isSchoolDay,
              active: true,
            }),
          );
          const cutoff = weekCutoffDate(monday, overrides);
          const lastOpenOffset = openFlags.lastIndexOf(true);
          const expected = addPlanningDays(
            monday,
            lastOpenOffset >= 0 ? lastOpenOffset : 4,
          );
          expect(cutoff).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: 0, max: 14 * 86_400_000 }),
        nonAmbiguous22ZoneArb,
        (t1, deltaMs, timeZone) => {
          const t2 = new Date(t1.getTime() + deltaMs);
          const eff1 = nextRecurringEffectiveDate(t1, timeZone);
          const eff2 = nextRecurringEffectiveDate(t2, timeZone);

          expect(new Date(`${eff1}T00:00:00Z`).getUTCDay()).toBe(1);
          expect(new Date(`${eff2}T00:00:00Z`).getUTCDay()).toBe(1);
          const w1 = planningWeeks(t1, timeZone).start;
          expect([addPlanningDays(w1, 7), addPlanningDays(w1, 14)]).toContain(eff1);
          expect(eff1 <= eff2).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("responseDeadline, oneNegotiationAction, and isOddSessionTime obey exact boundary rules", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: -3_600_000, max: RESPONSE_WINDOW_MS + 3_600_000 }),
        (deliveredAt, offsetMs) => {
          const cutoffAt = new Date(deliveredAt.getTime() + offsetMs);
          const dl = responseDeadline(deliveredAt, cutoffAt);
          if (offsetMs > RESPONSE_WINDOW_MS) {
            expect(dl?.getTime()).toBe(deliveredAt.getTime() + RESPONSE_WINDOW_MS);
          } else {
            expect(dl).toBeNull();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 6 }),
        fc.constantFrom<"ACCEPT" | "REJECT">("ACCEPT", "REJECT"),
        (stage, decision) => {
          const action = oneNegotiationAction(stage, decision);
          if (decision === "ACCEPT") {
            expect(action).toBe("AGREE");
          } else {
            expect(action).toBe(stage >= 3 ? "CANCEL" : "COUNTER");
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1395 }), (startMin) => {
        const endMin = startMin + PLANNED_SESSION_MINUTES;
        expect(isOddSessionTime(startMin)).toBe(
          startMin < NORMAL_TUTORING_START_MIN || endMin > NORMAL_TUTORING_END_MIN,
        );
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("refresh-boundary predicates never retroactively cancel a started session when cutoff was saved at/after start", () => {
    const refreshStateArb = fc.constantFrom(
      "SCHEDULED",
      "CANCELLED",
      "COMPLETED",
      "DRAFT",
    );

    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: -7_200_000, max: 7_200_000 }),
        fc.integer({ min: -7_200_000, max: 7_200_000 }),
        fc.integer({ min: -7_200_000, max: 7_200_000 }),
        refreshStateArb,
        fc.boolean(),
        (startsAt, execDelta, updatedDelta, nowDelta, state, persistedSuppressed) => {
          const endsAt = new Date(startsAt.getTime() + 45 * 60_000);
          const executeAt = new Date(startsAt.getTime() + execDelta);
          const updatedAt = new Date(startsAt.getTime() + updatedDelta);
          const now = new Date(startsAt.getTime() + nowDelta);

          const schedule: SessionRefreshSchedule = {
            sourceTermId: "term-1",
            state,
            executeAt,
            version: 1,
            updatedAt,
          };

          const exceeds = sessionExceedsRefresh({ endsAt }, schedule);
          expect(exceeds).toBe(
            state === "SCHEDULED" && endsAt.getTime() > executeAt.getTime(),
          );

          const suppressed = sessionRefreshSuppressed(
            { startsAt, endsAt },
            schedule,
            now,
          );
          if (startsAt.getTime() <= now.getTime() && updatedAt.getTime() >= startsAt.getTime()) {
            expect(suppressed).toBe(false);
          } else {
            expect(suppressed).toBe(exceeds);
          }

          const schedules = new Map([["term-1", schedule]]);
          const sourceSuppressed = sessionRequestSourceSuppressed(
            {
              startsAt,
              endsAt,
              refreshSuppressed: persistedSuppressed,
              plan: { termId: "term-1" },
            },
            schedules,
            now,
          );
          expect(sourceSuppressed).toBe(persistedSuppressed || suppressed);
          expect(sessionRequestSourceSuppressed(undefined, schedules, now)).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  // Regression invariant (#976): transient worker retry failures (attempts 1..4)
  // keep state SCHEDULED and must preserve updatedAt so pre-announced suppression
  // never flips false after lesson start, until attempt 5 transitions to FAILED.
  it("recordScheduledRefreshFailure preserves pre-start updatedAt across retries 1..4 until terminal FAILED", async () => {
    await fc.assert(
      fc.asyncProperty(
        boundedDateArb,
        fc.integer({ min: 1, max: 7_200_000 }),
        fc.integer({ min: -7_200_000, max: 45 * 60_000 - 1 }),
        fc.integer({ min: 0, max: 7_200_000 }),
        fc.integer({ min: 0, max: 7_200_000 }),
        fc.integer({ min: 1, max: 4 }),
        async (
          startsAt,
          savedBeforeStartMs,
          executeOffsetFromStartMs,
          retryAfterStartMs,
          readAfterStartMs,
          retriesBeforeCheck,
        ) => {
          const endsAt = new Date(startsAt.getTime() + 45 * 60_000);
          const savedAt = new Date(startsAt.getTime() - savedBeforeStartMs);
          const executeAt = new Date(
            startsAt.getTime() + executeOffsetFromStartMs,
          );
          const retryAt = new Date(startsAt.getTime() + retryAfterStartMs);
          const readNow = new Date(startsAt.getTime() + readAfterStartMs);

          const stored = {
            id: "prop-refresh",
            sourceTermId: "term-1",
            sourceSchoolYear: "26-27",
            sourceQuarter: "Q1",
            destinationSchoolYear: "26-27",
            destinationQuarter: "Q2",
            semesterMode: false,
            executeAt,
            timeZone: "UTC",
            state: "SCHEDULED",
            version: 1,
            expectedPreparation: {},
            authorizedById: "head-1",
            authorityRevision: 1,
            authorizedByName: "Head",
            attempts: 0,
            blockedReason: null as string | null,
            completedAt: null as Date | null,
            createdAt: savedAt,
            updatedAt: savedAt,
          };

          const mockTx = {
            $executeRaw: async () => 1,
            $queryRaw: async () => [],
            scheduledProgramRefresh: {
              findUnique: async ({ where }: { where: { id: string } }) =>
                where.id === stored.id ? { ...stored } : null,
              update: async ({
                data,
              }: {
                where: { id: string };
                data: {
                  attempts: number;
                  version: { increment: number };
                  state: string;
                  blockedReason: string | null;
                  updatedAt?: Date;
                };
              }) => {
                stored.attempts = data.attempts;
                stored.version += data.version.increment;
                stored.state = data.state;
                stored.blockedReason = data.blockedReason;
                stored.updatedAt = data.updatedAt ?? retryAt;
                return { ...stored };
              },
            },
            auditLog: { create: async () => ({ id: "audit-1" }) },
            user: { findMany: async () => [] },
            notification: { createMany: async () => ({ count: 0 }) },
          } as unknown as DomainDb;

          expect(sessionRefreshSuppressed({ startsAt, endsAt }, stored, readNow)).toBe(
            true,
          );

          for (let attempt = 1; attempt <= retriesBeforeCheck; attempt++) {
            await recordScheduledRefreshFailure(
              mockTx,
              stored.id,
              stored.version,
            );
            expect(stored.state).toBe("SCHEDULED");
            expect(stored.attempts).toBe(attempt);
            expect(stored.updatedAt.getTime()).toBe(savedAt.getTime());
            expect(
              sessionRefreshSuppressed({ startsAt, endsAt }, stored, readNow),
            ).toBe(true);
          }

          for (let attempt = retriesBeforeCheck + 1; attempt <= 5; attempt++) {
            await recordScheduledRefreshFailure(
              mockTx,
              stored.id,
              stored.version,
            );
          }
          expect(stored.state).toBe("FAILED");
          expect(stored.attempts).toBe(5);
          expect(stored.updatedAt.getTime()).toBe(retryAt.getTime());
          expect(
            sessionRefreshSuppressed({ startsAt, endsAt }, stored, readNow),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("tutorUpcoming keeps ongoing sessions visible, excludes needsRepair groups, and sorts deterministically by (start, id)", () => {
    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.integer({ min: 480, max: 1200 }),
        fc.integer({ min: 0, max: 44 }),
        nonDstZoneArb,
        (date, startMin, elapsedMin, timeZone) => {
          const endMin = startMin + 45;
          const dayOfWeek = new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
          const start = parseProgramDateTime(
            `${date}T${minToHm(startMin)}`,
            timeZone,
          );
          const nowOngoing = new Date(start.getTime() + elapsedMin * 60_000);
          const nowEnded = new Date(start.getTime() + 45 * 60_000);

          const goodPairing: UpcomingPairing = {
            id: "p-ok",
            groupId: null,
            group: null,
            scheduleConfirmed: true,
            dayOfWeek,
            startMin,
            endMin,
            roomId: "r1",
            timeSlotId: "slot1",
            subject: "Math",
            room: { name: "Room 101" },
            tutees: [{ tuteeId: "s1" }],
          };
          // Broken group: single member with a groupId -> needsRepair
          const brokenGroupPairing: UpcomingPairing = {
            id: "p-broken",
            groupId: "g-broken",
            group: { primaryPairingId: "p-broken" },
            scheduleConfirmed: true,
            dayOfWeek,
            startMin,
            endMin,
            roomId: "r2",
            timeSlotId: "slot1",
            subject: "Physics",
            room: { name: "Room 102" },
            tutees: [{ tuteeId: "s2" }],
          };
          const interviews: UpcomingInterview[] = [
            {
              id: "iv-b",
              name: "B",
              status: "INTERVIEW",
              isInvalid: false,
              interviewAt: new Date(nowOngoing.getTime() + 60_000),
            },
            {
              id: "iv-a",
              name: "A",
              status: "PENDING",
              isInvalid: false,
              interviewAt: new Date(nowOngoing.getTime() + 60_000),
            },
            {
              id: "iv-invalid",
              name: "Invalid",
              status: "PENDING",
              isInvalid: true,
              interviewAt: new Date(nowOngoing.getTime() + 60_000),
            },
          ];

          const resOngoing = tutorUpcoming({
            pairings: [goodPairing, brokenGroupPairing],
            interviews,
            now: nowOngoing,
            timeZone,
            // Ensure `date` is a school day even on weekends
            schoolCalendar: [{ date, isSchoolDay: true, timetableWeekday: dayOfWeek, active: true }],
          });
          expect(resOngoing.groupsNeedingRepair).toBe(1);
          expect(resOngoing.events.some((e) => e.id === `session:p-ok:${date}`)).toBe(true);
          expect(resOngoing.events.some((e) => e.id.includes("g-broken"))).toBe(false);
          expect(resOngoing.events.some((e) => e.id === "interview:iv-invalid")).toBe(false);

          // Deterministic (start, id) sort
          for (let i = 1; i < resOngoing.events.length; i++) {
            const prev = resOngoing.events[i - 1];
            const curr = resOngoing.events[i];
            if (!prev || !curr) continue;
            const cmp =
              prev.start.getTime() - curr.start.getTime() ||
              (prev.id < curr.id ? -1 : prev.id > curr.id ? 1 : 0);
            expect(cmp).toBeLessThanOrEqual(0);
          }

          // Once `now === end`, the session is no longer upcoming
          const resEnded = tutorUpcoming({
            pairings: [goodPairing],
            interviews: [],
            now: nowEnded,
            timeZone,
            schoolCalendar: [{ date, isSchoolDay: true, timetableWeekday: dayOfWeek, active: true }],
          });
          expect(resEnded.events.some((e) => e.id === `session:p-ok:${date}`)).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 6. School calendar overrides, holiday grouping & reminders (e5fc39bfc)
// ============================================================================
describe("6. School calendar overrides, holiday grouping & reminders (e5fc39bfc)", () => {
  it("schoolCalendarRangeDates and schoolCalendarHolidayUnionDates obey span, contiguity, cap, and symmetry", () => {
    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.integer({ min: 0, max: 365 }),
        isoDateKeyArb,
        fc.integer({ min: 0, max: 60 }),
        (from1, span1, from2, span2) => {
          const to1 = addPlanningDays(from1, span1);
          const to2 = addPlanningDays(from2, span2);
          const range1 = schoolCalendarRangeDates(from1, to1);

          expect(range1.length).toBe(span1 + 1);
          expect(range1[0]).toBe(from1);
          expect(range1.at(-1)).toBe(to1);
          for (let i = 1; i < range1.length; i++) {
            const prev = range1[i - 1];
            const curr = range1[i];
            if (prev && curr) {
              expect(nextCalendarDate(prev)).toBe(curr);
            }
          }

          // Reversed or >366 days throws RangeError
          if (span1 > 0) {
            expect(() => schoolCalendarRangeDates(to1, from1)).toThrow(RangeError);
          }
          expect(() =>
            schoolCalendarRangeDates(from1, addPlanningDays(from1, 366)),
          ).toThrow(RangeError);

          // Union symmetry and sorted unique set equality
          const uAB = schoolCalendarHolidayUnionDates(from1, to1, from2, to2);
          const uBA = schoolCalendarHolidayUnionDates(from2, to2, from1, to1);
          expect(uAB).toEqual(uBA);
          expect(uAB).toEqual(
            sortedUniqueStrings([
              ...range1,
              ...schoolCalendarRangeDates(from2, to2),
            ]),
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("groupSchoolCalendarHolidays conserves active closed days, groups contiguous trimmed notes, and caps each group at 366 days", () => {
    const holidayDayListArb: fc.Arbitrary<SchoolCalendarHolidayDay[]> = fc
      .tuple(
        isoDateKeyArb,
        fc.uniqueArray(fc.integer({ min: 0, max: 30 }), {
          minLength: 0,
          maxLength: 20,
        }),
      )
      .chain(([base, offsets]) =>
        fc.tuple(
          ...offsets.map((offset) =>
            fc.record({
              date: fc.constant(addPlanningDays(base, offset)),
              isSchoolDay: fc.boolean(),
              active: fc.boolean(),
              note: fc.constantFrom(null, "", "  ", "Spring Break", " Spring Break ", "National Day"),
              version: fc.integer({ min: 1, max: 10 }),
            }),
          ),
        ),
      );

    fc.assert(
      fc.property(
        holidayDayListArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 20, maxLength: 20 }),
        (days, permKeys) => {
          const groups = groupSchoolCalendarHolidays(days);
          const permGroups = groupSchoolCalendarHolidays(
            permuteWithKeys(days, permKeys),
          );
          expect(permGroups).toEqual(groups);

          const expectedClosedDates = sortedUniqueStrings(
            days.filter((d) => d.active && !d.isSchoolDay).map((d) => d.date),
          );
          const groupedDates = groups.flatMap((g) => g.days.map((d) => d.date));
          expect(groupedDates).toEqual(expectedClosedDates);

          for (const g of groups) {
            expect(g.days.length).toBeGreaterThanOrEqual(1);
            expect(g.days.length).toBeLessThanOrEqual(366);
            expect(g.from).toBe(g.days[0]?.date);
            expect(g.to).toBe(g.days.at(-1)?.date);
            for (const d of g.days) {
              expect((d.note ?? "").trim()).toBe(g.note);
            }
            for (let i = 1; i < g.days.length; i++) {
              const prev = g.days[i - 1];
              const curr = g.days[i];
              if (prev && curr) {
                expect(nextCalendarDate(prev.date)).toBe(curr.date);
              }
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // 366-day cap split check
    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.integer({ min: 367, max: 400 }),
        (start, totalDays) => {
          const longRun: SchoolCalendarHolidayDay[] = Array.from(
            { length: totalDays },
            (_, idx) => ({
              date: addPlanningDays(start, idx),
              isSchoolDay: false,
              active: true,
              note: " Long Break ",
              version: 1,
            }),
          );
          const groups = groupSchoolCalendarHolidays(longRun);
          expect(groups.length).toBe(2);
          expect(groups[0]?.days.length).toBe(366);
          expect(groups[1]?.days.length).toBe(totalDays - 366);
          expect(groups[0]?.note).toBe("Long Break");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("resolveSchoolCalendarDay matches createSchoolCalendarSnapshot with mutation isolation and inactive tombstone restoration", () => {
    const overrideArb: fc.Arbitrary<SchoolCalendarOverride> = fc.record({
      date: fc.constantFrom(
        "2025-05-05",
        "2025-05-06",
        "2025-05-10",
        "2025-05-11",
      ),
      isSchoolDay: fc.boolean(),
      timetableWeekday: fc.option(weekdayArb, { nil: null }),
      active: fc.option(fc.boolean(), { nil: undefined }),
      version: fc.option(fc.integer({ min: 1, max: 20 }), { nil: undefined }),
      scheduleRevision: fc.option(fc.integer({ min: 1, max: 20 }), {
        nil: undefined,
      }),
    });

    fc.assert(
      fc.property(
        fc.array(overrideArb, { minLength: 0, maxLength: 8 }),
        fc.constantFrom("2025-05-05", "2025-05-06", "2025-05-10", "2025-05-11", "2025-05-12"),
        (overrides, queryDate) => {
          const mutableCopy = overrides.map((o) => ({ ...o }));
          const snapshot = createSchoolCalendarSnapshot(mutableCopy);
          const direct = resolveSchoolCalendarDay(queryDate, overrides);
          const viaSnapshot = snapshot.resolve(queryDate);
          expect(viaSnapshot).toEqual(direct);

          // Mutation isolation (both source array and returned day object)
          if (mutableCopy[0]) {
            mutableCopy[0].isSchoolDay = !mutableCopy[0].isSchoolDay;
            mutableCopy[0].active = false;
          }
          mutableCopy.push({ date: queryDate, isSchoolDay: false, active: true });
          viaSnapshot.isSchoolDay = !viaSnapshot.isSchoolDay;
          expect(snapshot.resolve(queryDate)).toEqual(direct);

          // Inactive tombstone restores civil weekday defaults while preserving revision
          const tombstone: SchoolCalendarOverride = {
            date: queryDate,
            isSchoolDay: false,
            timetableWeekday: 1,
            active: false,
            version: 4,
            scheduleRevision: 7,
          };
          const resolvedTombstone = resolveSchoolCalendarDay(queryDate, [tombstone]);
          const civilWeekday = new Date(`${queryDate}T00:00:00Z`).getUTCDay() || 7;
          expect(resolvedTombstone.isSchoolDay).toBe(civilWeekday <= 5);
          expect(resolvedTombstone.effectiveTimetableWeekday).toBe(
            civilWeekday <= 5 ? civilWeekday : null,
          );
          expect(resolvedTombstone.calendarRevision).toBe(7);

          // programCalendarWrite defaults omitted endDate and rejects inverted ranges
          const parsed = programCalendarWrite.safeParse({
            date: queryDate,
            reason: "Holiday",
            expectedVersion: 0,
          });
          expect(parsed.success).toBe(true);
          if (parsed.success) {
            expect(parsed.data.endDate).toBe(queryDate);
          }
          expect(
            programCalendarWrite.safeParse({
              date: queryDate,
              endDate: addPlanningDays(queryDate, -1),
              reason: "Invalid",
              expectedVersion: 0,
            }).success,
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("schoolCalendarReminderDue obeys [prevDay 18:00, date 12:00) and schoolCalendarNotificationId is deterministic and hides raw userId", () => {
    fc.assert(
      fc.property(isoDateKeyArb, nonDstZoneArb, (date, timeZone) => {
        const prev = addPlanningDays(date, -1);
        const before = parseProgramDateTime(`${prev}T17:59`, timeZone);
        const atStart = parseProgramDateTime(`${prev}T18:00`, timeZone);
        const beforeEnd = parseProgramDateTime(`${date}T11:59`, timeZone);
        const atEnd = parseProgramDateTime(`${date}T12:00`, timeZone);

        expect(schoolCalendarReminderDue(date, before, timeZone)).toBe(false);
        expect(schoolCalendarReminderDue(date, atStart, timeZone)).toBe(true);
        expect(schoolCalendarReminderDue(date, beforeEnd, timeZone)).toBe(true);
        expect(schoolCalendarReminderDue(date, atEnd, timeZone)).toBe(false);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.integer({ min: 0, max: 100 }),
        fc.constantFrom<"changed" | "reset" | "upcoming">(
          "changed",
          "reset",
          "upcoming",
        ),
        safeIdArb(8, 24),
        safeIdArb(8, 24),
        (date, rev, phase, userA, userB) => {
          const userIdA = `user_${userA}`;
          const userIdB = `user_${userB}`;
          const id1 = schoolCalendarNotificationId(date, rev, phase, userIdA);
          const id2 = schoolCalendarNotificationId(date, rev, phase, userIdA);
          expect(id1).toBe(id2);
          expect(id1).not.toContain(userIdA);
          expect(id1).toMatch(
            new RegExp(`^school-calendar:${date}:${rev}:${phase}:[0-9a-f]{64}$`),
          );
          if (userIdA !== userIdB) {
            expect(
              schoolCalendarNotificationId(date, rev, phase, userIdB),
            ).not.toBe(id1);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 7. Tutoring pause policy history & session notice copy sanitization (b2a6a5f5c, 08c154bf7, 234301f3d)
// ============================================================================
describe("7. Tutoring pause policy history & session notice copy sanitization (b2a6a5f5c, 08c154bf7, 234301f3d)", () => {
  it("isRegularTutoringPausedAt never resurrects removed/shortened pauses, ignores effectiveAt >= startsAt, and is permutation-invariant", () => {
    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.integer({ min: 2, max: 10 }),
        boundedDateArb,
        fc.constantFrom<"remove" | "notice" | "shorten">(
          "remove",
          "notice",
          "shorten",
        ),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 6, maxLength: 6 }),
        (sourceDate, spanDays, startsAt, resolution, permKeys) => {
          const targetDate = addPlanningDays(sourceDate, spanDays);
          const oldEnd = addPlanningDays(sourceDate, spanDays + 2);
          const tEarly = new Date(startsAt.getTime() - 120_000);
          const tLater = new Date(startsAt.getTime() - 60_000);
          const tAtStart = new Date(startsAt.getTime());
          const tFuture = new Date(startsAt.getTime() + 60_000);

          const revisions: TutoringPolicyRevision[] = [
            {
              id: 1n,
              date: sourceDate,
              endDate: oldEnd,
              active: true,
              schedulingEffect: "PAUSE_REGULAR",
              effectiveAt: tEarly,
            },
            {
              id: 2n,
              date: sourceDate,
              endDate:
                resolution === "shorten"
                  ? addPlanningDays(sourceDate, spanDays - 1)
                  : oldEnd,
              active: resolution !== "remove",
              schedulingEffect:
                resolution === "notice" ? "NOTICE" : "PAUSE_REGULAR",
              effectiveAt: tLater,
            },
            // Future revisions at or after startsAt must be completely ignored
            {
              id: 3n,
              date: sourceDate,
              endDate: oldEnd,
              active: true,
              schedulingEffect: "PAUSE_REGULAR",
              effectiveAt: tAtStart,
            },
            {
              id: 4n,
              date: sourceDate,
              endDate: oldEnd,
              active: true,
              schedulingEffect: "PAUSE_REGULAR",
              effectiveAt: tFuture,
            },
          ];

          // Must NOT resurrect the old pause under any permutation
          expect(
            isRegularTutoringPausedAt(
              targetDate,
              startsAt,
              permuteWithKeys(revisions, permKeys),
            ),
          ).toBe(false);

          // At an earlier instant between tEarly and tLater, the pause WAS active
          const mid = new Date(startsAt.getTime() - 90_000);
          expect(
            isRegularTutoringPausedAt(
              targetDate,
              mid,
              permuteWithKeys(revisions, permKeys),
            ),
          ).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("tutoringPauseSemanticRanges is permutation-invariant and matches isRegularTutoringPaused", () => {
    const rangeArb: fc.Arbitrary<TutoringPauseRange> = fc
      .tuple(
        isoDateKeyArb,
        fc.integer({ min: 0, max: 14 }),
        fc.option(fc.boolean(), { nil: undefined }),
        fc.constantFrom("PAUSE_REGULAR", "NOTICE", undefined),
      )
      .map(([date, span, active, schedulingEffect]) => ({
        date,
        endDate: addPlanningDays(date, span),
        active,
        schedulingEffect,
      }));

    fc.assert(
      fc.property(
        fc.array(rangeArb, { minLength: 0, maxLength: 8 }),
        isoDateKeyArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 8, maxLength: 8 }),
        (ranges, queryDate, permKeys) => {
          const sem = tutoringPauseSemanticRanges(ranges);
          const semPerm = tutoringPauseSemanticRanges(
            permuteWithKeys(ranges, permKeys),
          );
          expect(semPerm).toEqual(sem);

          const paused = isRegularTutoringPaused(queryDate, ranges);
          const fromSem = sem.some(([s, e]) => s <= queryDate && e >= queryDate);
          expect(paused).toBe(fromSem);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("sessionNoticeContext sanitizes control chars, ranges, and ISO dates; sessionPlanningNoticeCopy separates explicit vs auto-accept, obsolete, and prototype fallbacks", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 20),
        fc.constantFrom("\u0000", "\u0007", "\n", "\r", "\t", "\u007f"),
        isoDateKeyArb,
        boundedDateArb,
        (cleanLabel, ctrlChar, dateA, instant) => {
          const badLabel = `${cleanLabel}${ctrlChar}x`;
          const dateBefore = addPlanningDays(dateA, -1);

          // Control chars, inverted pause range, and non-canonical ISO strings are stripped
          const badCtx = sessionNoticeContext({
            subjectLabel: badLabel,
            roomLabel: "   ",
            startsAt: instant.toISOString().replace(".000Z", "Z").replace(/\.\d{3}Z$/, "Z"),
            endsAt: "2025-02-30T10:00:00.000Z",
            outcomeReason: "TUTORING_PAUSE",
            pauseStartDate: dateA,
            pauseEndDate: dateBefore,
            recipientRole: "tutor",
          });
          expect(badCtx.subjectLabel).toBeUndefined();
          expect(badCtx.roomLabel).toBeUndefined();
          expect(badCtx.startsAt).toBeUndefined();
          expect(badCtx.endsAt).toBeUndefined();
          expect(badCtx.outcomeReason).toBeUndefined();
          expect(badCtx.pauseStartDate).toBeUndefined();
          expect(badCtx.recipientRole).toBeUndefined();

          // Valid fields survive cleanly
          const goodCtx = sessionNoticeContext({
            subjectLabel: `  ${cleanLabel}  `,
            startsAt: instant.toISOString(),
            outcomeReason: "TUTORING_PAUSE",
            pauseStartDate: dateBefore,
            pauseEndDate: dateA,
            recipientRole: "tutee",
          });
          expect(goodCtx.subjectLabel).toBe(cleanLabel);
          expect(goodCtx.startsAt).toBe(instant.toISOString());
          expect(goodCtx.outcomeReason).toBe("TUTORING_PAUSE");
          expect(goodCtx.pauseStartDate).toBe(dateBefore);
          expect(goodCtx.pauseEndDate).toBe(dateA);
          expect(goodCtx.recipientRole).toBe("tutee");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        prototypeKeyArb,
        fc.constantFrom<"en" | "zh">("en", "zh"),
        (protoEvent, locale) => {
          // Prototype/unknown event falls back safely to "stale"
          const protoCopy = sessionPlanningNoticeCopy(protoEvent, {}, false, locale);
          const staleCopy = sessionPlanningNoticeCopy("stale", {}, false, locale);
          expect(protoCopy).toEqual(staleCopy);

          // Explicit acceptance vs auto-accept copy separation
          const explicitCopy = sessionPlanningNoticeCopy(
            "proposed",
            { isActionable: true, requiresExplicitAcceptance: true },
            false,
            locale,
          );
          const autoCopy = sessionPlanningNoticeCopy(
            "proposed",
            { isActionable: true, requiresExplicitAcceptance: false },
            false,
            locale,
          );
          if (locale === "en") {
            expect(explicitCopy.text).toContain("Explicit agreement required");
            expect(explicitCopy.text).not.toContain("accepted automatically");
            expect(autoCopy.text).toContain("accepted automatically");
          } else {
            expect(explicitCopy.text).toContain("需要明确同意");
            expect(explicitCopy.text).not.toContain("自动接受");
            expect(autoCopy.text).toContain("自动接受");
          }

          // Obsolete suppresses actionable reply instructions
          const obsoleteCopy = sessionPlanningNoticeCopy(
            "proposed",
            { isActionable: true, requiresExplicitAcceptance: true },
            true,
            locale,
          );
          expect(obsoleteCopy.text).not.toContain("Explicit agreement required");
          expect(obsoleteCopy.text).not.toContain("需要明确同意");
          expect(obsoleteCopy.text).not.toContain("accepted automatically");
          expect(obsoleteCopy.text).not.toContain("自动接受");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("sessionNoticeContext and sessionPlanningNoticeCopy interpolate arbitrary responseWindowHours (1..168) across all 4 auto-accept/actionable templates with default-24 fallback (#1464)", () => {
    const validHoursArb = fc.integer({
      min: PROGRAM_TIMING_BOUNDS.sessionResponseWindowHours.min,
      max: PROGRAM_TIMING_BOUNDS.sessionResponseWindowHours.max,
    });
    const invalidHoursArb = fc.oneof(
      fc.constant(0),
      fc.integer({ min: -100, max: -1 }),
      fc.integer({
        min: PROGRAM_TIMING_BOUNDS.sessionResponseWindowHours.max + 1,
        max: 500,
      }),
      fc.constant(1.5),
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.constant("24" as unknown as number),
      fc.constant(null as unknown as number),
    );
    const templateCaseArb = fc.constantFrom(
      { event: "response_autoaccepted", baseContext: { kind: "CANCEL" } },
      { event: "response_autoaccepted", baseContext: {} },
      { event: "autoaccepted", baseContext: {} },
      {
        event: "proposed",
        baseContext: { isActionable: true, requiresExplicitAcceptance: false },
      },
      {
        event: "countered",
        baseContext: { isActionable: true, requiresExplicitAcceptance: false },
      },
      {
        event: "cancellation_proposed",
        baseContext: { isActionable: true, requiresExplicitAcceptance: false },
      },
    );

    fc.assert(
      fc.property(
        validHoursArb,
        validHoursArb,
        invalidHoursArb,
        templateCaseArb,
        fc.constantFrom<"en" | "zh">("en", "zh"),
        (ctxHours, fallbackHours, badHours, tpl, locale) => {
          const defaultHours =
            DEFAULT_PROGRAM_TIMING_SETTINGS.sessionResponseWindowHours;
          expect(
            sessionNoticeContext({ responseWindowHours: ctxHours })
              .responseWindowHours,
          ).toBe(ctxHours);
          expect(
            sessionNoticeContext({ responseWindowHours: badHours })
              .responseWindowHours,
          ).toBeUndefined();

          const expectedPattern = (h: number) =>
            locale === "en"
              ? new RegExp(`(?<!\\d)${h}-hour`)
              : new RegExp(`(?<!\\d)${h} 小时`);

          // 1. Valid context.responseWindowHours wins over fallback arg.
          const fromContext = sessionPlanningNoticeCopy(
            tpl.event,
            { ...tpl.baseContext, responseWindowHours: ctxHours },
            false,
            locale,
            fallbackHours,
          );
          expect(fromContext.text).toMatch(expectedPattern(ctxHours));
          if (ctxHours !== defaultHours) {
            expect(fromContext.text).not.toMatch(expectedPattern(defaultHours));
          }

          // 2. Omitted/invalid context.responseWindowHours uses valid 5th arg.
          const fromFallback = sessionPlanningNoticeCopy(
            tpl.event,
            { ...tpl.baseContext, responseWindowHours: badHours },
            false,
            locale,
            fallbackHours,
          );
          expect(fromFallback.text).toMatch(expectedPattern(fallbackHours));
          if (fallbackHours !== defaultHours) {
            expect(fromFallback.text).not.toMatch(
              expectedPattern(defaultHours),
            );
          }

          // 3. Both omitted/invalid fall back cleanly to default 24.
          const fromDefault = sessionPlanningNoticeCopy(
            tpl.event,
            { ...tpl.baseContext, responseWindowHours: badHours },
            false,
            locale,
            badHours,
          );
          expect(fromDefault.text).toMatch(expectedPattern(defaultHours));
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 8. Tutor workload projections (ab1ea4e8a, 5e21cbc84, 975188f82)
// ============================================================================
describe("8. Tutor workload projections (ab1ea4e8a, 5e21cbc84, 975188f82)", () => {
  it("assignedBlocks isolates invalid groups and proposedAssignedCount retains multi-member blocks on partial replacement", () => {
    const blockArb: fc.Arbitrary<AssignedBlock> = fc.record({
      id: safeIdArb(2, 10),
      tutorId: fc.constant("tutor-1"),
      termId: fc.constantFrom("t1", "t2"),
      groupId: fc.constantFrom(null, "g1", "g2"),
      groupValid: fc.boolean(),
      scheduleConfirmed: fc.boolean(),
      dayOfWeek: weekdayArb,
      startMin: fc.constant(540),
      endMin: fc.constant(585),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(blockArb, {
          minLength: 1,
          maxLength: 8,
          selector: (b) => b.id,
        }),
        (pairings) => {
          const blocks = assignedBlocks(pairings);

          // Invalid groups never coalesce siblings
          for (const p of pairings) {
            if (!p.groupId || p.groupValid === false) {
              const ownBlock = blocks.find((b) =>
                b.key === JSON.stringify(["pairing", p.termId, p.id]),
              );
              expect(ownBlock).toBeDefined();
              expect(ownBlock?.pairingIds).toEqual([p.id]);
            }
          }

          // Replacing only one member of a multi-member block retains that block; replacing all removes it
          const multiBlock = blocks.find((b) => b.pairingIds.length >= 2);
          if (multiBlock) {
            const firstId = multiBlock.pairingIds[0];
            if (firstId) {
              const partialCount = proposedAssignedCount(blocks, [
                { replacingPairingId: firstId },
              ]);
              expect(partialCount).toBe(blocks.length);
            }
            const fullReplaceProposals: WorkloadProposal[] =
              multiBlock.pairingIds.map((replacingPairingId) => ({
                replacingPairingId,
              }));
            expect(proposedAssignedCount(blocks, fullReplaceProposals)).toBe(
              blocks.length - 1,
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("effectivePreferredMaximum, workloadWarning precedence, and workloadPreferenceInput bounds hold across all inputs", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("ACTIVE", "INACTIVE", "OPTED_OUT", "PENDING"),
        fc.option(fc.integer({ min: 0, max: 4 }), { nil: null }),
        (status, saved) => {
          const eff = effectivePreferredMaximum(status, saved);
          expect(eff).toBe(status === "ACTIVE" ? saved : 0);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 0, max: 8 }),
        fc.option(fc.integer({ min: 0, max: 6 }), { nil: null }),
        (current, proposed, preferred) => {
          const warning = workloadWarning(current, proposed, preferred);
          if (preferred === null) {
            expect(warning).toBeNull();
          } else if (proposed > preferred && proposed > current) {
            expect(warning).toBe("proposedOver");
          } else if (current > preferred) {
            expect(warning).toBe("over");
          } else if (current === preferred) {
            expect(warning).toBe("reached");
          } else {
            expect(warning).toBeNull();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: -5, max: 10 }),
        fc.integer({ min: -2, max: 100 }),
        (preferredMaximum, expectedVersion) => {
          const parsed = workloadPreferenceInput.safeParse({
            preferredMaximum,
            expectedVersion,
          });
          expect(parsed.success).toBe(
            preferredMaximum >= 0 &&
              preferredMaximum <= 4 &&
              expectedVersion >= 0,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 9. Meeting quarter resolution, auto-exemption, excuse cutoff & period algebra (e4504f376 / #851, 83370bf85, 69b811c25)
// ============================================================================
describe("9. Meeting quarter resolution, auto-exemption, excuse cutoff & period algebra (e4504f376 / #851, 83370bf85, 69b811c25)", () => {
  it("canExcusePersonalMeeting enforces inclusive 45-minute boundary and personalSchedulePage enforces pageInfo invariants", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: -3_600_000, max: MEETING_EXCUSE_CUTOFF_MS + 3_600_000 }),
        (meetingDate, deltaBeforeMs) => {
          const now = new Date(meetingDate.getTime() - deltaBeforeMs);
          expect(canExcusePersonalMeeting(meetingDate, now)).toBe(
            deltaBeforeMs >= MEETING_EXCUSE_CUTOFF_MS,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.array(
          fc.record({ id: safeIdArb(2, 10), at: boundedDateArb }),
          { minLength: 0, maxLength: 15 },
        ),
        fc.integer({ min: 1, max: 12 }),
        (rows, limit) => {
          const page = personalSchedulePage(rows, limit, (r) => ({
            at: r.at,
            id: r.id,
          }));
          expect(page.items.length).toBe(Math.min(rows.length, limit));
          expect(page.pageInfo.hasMore).toBe(rows.length > limit);
          if (rows.length > limit) {
            const last = page.items.at(-1);
            expect(page.pageInfo.nextCursor).toEqual(
              last ? { at: last.at, id: last.id } : null,
            );
          } else {
            expect(page.pageInfo.nextCursor).toBeNull();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("upcomingPreview puts needsAction items first (sortAt desc), then nearest upcoming (startsAt asc), capped at 3", () => {
    const previewItemsArb: fc.Arbitrary<SchedulePreviewItem[]> = fc
      .uniqueArray(safeIdArb(2, 10), { minLength: 0, maxLength: 10 })
      .chain((ids) =>
        fc.tuple(
          ...ids.map((id) =>
            fc.record({
              id: fc.constant(id),
              startsAt: fc.option(boundedDateArb, { nil: null }),
              sortAt: boundedDateArb,
              needsAction: fc.boolean(),
            }),
          ),
        ),
      );

    fc.assert(
      fc.property(
        previewItemsArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 10, maxLength: 10 }),
        (items, permKeys) => {
          const preview = upcomingPreview(items);
          const permPreview = upcomingPreview(permuteWithKeys(items, permKeys));
          expect(permPreview).toEqual(preview);
          expect(preview.length).toBe(Math.min(3, items.length));

          // Action-first ordering
          let seenNonAction = false;
          for (let i = 0; i < preview.length; i++) {
            const curr = preview[i];
            if (!curr) continue;
            if (!curr.needsAction) seenNonAction = true;
            else expect(seenNonAction).toBe(false);

            const prev = i > 0 ? preview[i - 1] : undefined;
            if (prev?.needsAction === curr.needsAction) {
              if (curr.needsAction) {
                expect(prev.sortAt.getTime()).toBeGreaterThanOrEqual(
                  curr.sortAt.getTime(),
                );
              } else {
                const prevTime = (prev.startsAt ?? prev.sortAt).getTime();
                const currTime = (curr.startsAt ?? curr.sortAt).getTime();
                expect(prevTime).toBeLessThanOrEqual(currTime);
              }
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolveTermForMeetingDate is permutation-invariant and prioritizes explicit date bounds; resolveEffectiveMeetingStatus enforces recorded precedence and auto-exemption", () => {
    const recentSchoolYearArb = fc
      .integer({ min: 20, max: 32 })
      .map((y) => `${y}-${y + 1}`);

    const uniqueTermsArb: fc.Arbitrary<MeetingTermWindow[]> = fc
      .uniqueArray(fc.tuple(recentSchoolYearArb, quarterArb), {
        minLength: 1,
        maxLength: 5,
        selector: ([sy, q]) => `${sy}:${q}`,
      })
      .chain((pairs) =>
        fc
          .tuple(
            fc.integer({ min: 0, max: pairs.length - 1 }),
            ...pairs.map(([schoolYear, quarter], idx) =>
              fc.record({
                id: fc.constant(`term_${idx}`),
                schoolYear: fc.constant(schoolYear),
                quarter: fc.constant(quarter),
                name: fc.constant(`${schoolYear} ${quarter}`),
                active: fc.constant(false),
                startDate: fc.option(boundedDateArb, { nil: null }),
                endOffsetDays: fc.option(fc.integer({ min: 1, max: 90 }), {
                  nil: null,
                }),
                createdAt: boundedDateArb,
              }),
            ),
          )
          .map(([activeIdx, ...rawTerms]) =>
            rawTerms.map((t, idx) => ({
              id: t.id,
              schoolYear: t.schoolYear,
              quarter: t.quarter,
              name: t.name,
              active: idx === activeIdx,
              startDate: t.startDate,
              endDate:
                t.startDate && t.endOffsetDays !== null
                  ? new Date(t.startDate.getTime() + t.endOffsetDays * 86_400_000)
                  : null,
              createdAt: t.createdAt,
            })),
          ),
      );

    const negativeOffsetZoneArb = fc.constantFrom(
      "America/New_York",
      "America/Los_Angeles",
      "America/Chicago",
      "America/Santiago",
    );
    const positiveOffsetZoneArb = fc.constantFrom(
      "Asia/Shanghai",
      "Asia/Tokyo",
      "Asia/Kolkata",
      "Pacific/Auckland",
    );
    const allOffsetZoneArb = fc.oneof(
      negativeOffsetZoneArb,
      positiveOffsetZoneArb,
      fc.constant("UTC"),
    );
    const dstOrCalendarDayArb = fc.oneof(
      isoDateKeyArb,
      fc.constantFrom(
        "2026-03-08",
        "2026-11-01",
        "2026-04-05",
        "2026-09-27",
        "2025-03-09",
        "2025-11-02",
      ),
    );

    fc.assert(
      fc.property(
        uniqueTermsArb,
        boundedDateArb,
        allOffsetZoneArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 5, maxLength: 5 }),
        (terms, meetingDate, timeZone, permKeys) => {
          const res = resolveTermForMeetingDate(meetingDate, terms, { timeZone });
          const permRes = resolveTermForMeetingDate(
            meetingDate,
            permuteWithKeys(terms, permKeys),
            { timeZone },
          );
          expect(permRes?.id).toBe(res?.id);

          // Explicit-bound priority check
          const explicitTerm: MeetingTermWindow = {
            id: "explicit-target",
            schoolYear: "22-23",
            quarter: "Q1",
            name: "22-23 Q1",
            active: false,
            startDate: new Date("2025-03-01T00:00:00Z"),
            endDate: new Date("2025-03-31T23:59:59Z"),
            createdAt: new Date("2022-09-01T00:00:00Z"),
          };
          const unboundedNewerTerm: MeetingTermWindow = {
            id: "unbounded-active",
            schoolYear: "24-25",
            quarter: "Q3",
            name: "24-25 Q3",
            active: true,
            startDate: null,
            endDate: null,
            createdAt: new Date("2025-03-10T00:00:00Z"),
          };
          expect(
            resolveTermForMeetingDate(
              new Date("2025-03-15T12:00:00Z"),
              [unboundedNewerTerm, explicitTerm],
              { timeZone: "UTC" },
            )?.id,
          ).toBe("explicit-target");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Calendar-day containment across negative- and positive-offset zones including DST dates
    // and UTC-midnight Term bounds (issue #1162 / #1190).
    fc.assert(
      fc.property(
        dstOrCalendarDayArb,
        fc.integer({ min: 0, max: 45 }),
        allOffsetZoneArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 3, maxLength: 3 }),
        (startDay, spanDays, timeZone, permKeys) => {
          const endDay = addPlanningDays(startDay, spanDays);
          const prevEndDay = addPlanningDays(startDay, -1);
          const prevStartDay = addPlanningDays(prevEndDay, -30);
          const nextStartDay = addPlanningDays(endDay, 1);

          const prevTerm: MeetingTermWindow = {
            id: "prev-term",
            schoolYear: "24-25",
            quarter: "Q1",
            name: "24-25 Q1",
            active: false,
            startDate: new Date(`${prevStartDay}T00:00:00.000Z`),
            endDate: new Date(`${prevEndDay}T00:00:00.000Z`),
            createdAt: new Date(`${prevStartDay}T00:00:00.000Z`),
          };
          const targetTerm: MeetingTermWindow = {
            id: "target-term",
            schoolYear: "24-25",
            quarter: "Q2",
            name: "24-25 Q2",
            active: false,
            startDate: new Date(`${startDay}T00:00:00.000Z`),
            endDate: new Date(`${endDay}T00:00:00.000Z`),
            createdAt: new Date(`${startDay}T00:00:00.000Z`),
          };
          const fallbackActiveTerm: MeetingTermWindow = {
            id: "later-active",
            schoolYear: "24-25",
            quarter: "Q3",
            name: "24-25 Q3",
            active: true,
            startDate: new Date(`${nextStartDay}T00:00:00.000Z`),
            endDate: null,
            createdAt: new Date(`${nextStartDay}T00:00:00.000Z`),
          };
          const terms = permuteWithKeys(
            [prevTerm, targetTerm, fallbackActiveTerm],
            permKeys,
          );

          // Start boundary (00:00 local) and end boundary (23:59:59.999 local, which is already
          // the next UTC calendar day in negative-offset zones) must both match targetTerm.
          const firstLocalInstant = programDayStart(startDay, timeZone);
          const lastLocalInstant = programDayEnd(endDay, timeZone);
          expect(
            resolveTermForMeetingDate(firstLocalInstant, terms, { timeZone })?.id,
          ).toBe("target-term");
          expect(
            resolveTermForMeetingDate(lastLocalInstant, terms, { timeZone })?.id,
          ).toBe("target-term");

          // Late evening on prevEndDay (23:59:59.999 local, which is already startDay in UTC
          // for negative-offset zones) must remain in prevTerm, never shifting into targetTerm.
          const prevDayEndInstant = programDayEnd(prevEndDay, timeZone);
          expect(
            resolveTermForMeetingDate(prevDayEndInstant, terms, { timeZone })?.id,
          ).toBe("prev-term");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Positive-offset early mornings (00:00–07:59 local time) on open-ended Term start dates
    // must match the open-ended term even when UTC timestamp is still on the previous UTC day.
    fc.assert(
      fc.property(
        dstOrCalendarDayArb,
        fc.integer({ min: 0, max: 479 }),
        positiveOffsetZoneArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 3, maxLength: 3 }),
        (openStartDay, earlyMinute, timeZone, permKeys) => {
          const prevEndDay = addPlanningDays(openStartDay, -1);
          const prevStartDay = addPlanningDays(prevEndDay, -30);
          const laterStartDay = addPlanningDays(openStartDay, 60);

          const endedEarlierTerm: MeetingTermWindow = {
            id: "ended-q1",
            schoolYear: "25-26",
            quarter: "Q1",
            name: "25-26 Q1",
            active: false,
            startDate: new Date(`${prevStartDay}T00:00:00.000Z`),
            endDate: new Date(`${prevEndDay}T00:00:00.000Z`),
            createdAt: new Date(`${prevStartDay}T00:00:00.000Z`),
          };
          const openEndedTerm: MeetingTermWindow = {
            id: "open-q2",
            schoolYear: "25-26",
            quarter: "Q2",
            name: "25-26 Q2",
            active: false,
            startDate: new Date(`${openStartDay}T00:00:00.000Z`),
            endDate: null,
            createdAt: new Date(`${openStartDay}T00:00:00.000Z`),
          };
          const futureActiveTerm: MeetingTermWindow = {
            id: "future-q3",
            schoolYear: "25-26",
            quarter: "Q3",
            name: "25-26 Q3",
            active: true,
            startDate: new Date(`${laterStartDay}T00:00:00.000Z`),
            endDate: null,
            createdAt: new Date(`${laterStartDay}T00:00:00.000Z`),
          };

          const earlyMorningInstant = new Date(
            programDayStart(openStartDay, timeZone).getTime() +
              earlyMinute * 60_000,
          );
          expect(programDateKey(earlyMorningInstant, timeZone)).toBe(
            openStartDay,
          );

          const terms = permuteWithKeys(
            [endedEarlierTerm, openEndedTerm, futureActiveTerm],
            permKeys,
          );
          expect(
            resolveTermForMeetingDate(earlyMorningInstant, terms, { timeZone })
              ?.id,
          ).toBe("open-q2");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Inter-term gap rejection: meetings strictly after an ended term's explicit endDate
    // must NEVER resolve back to that ended term even when later terms exist (issue #1162 / #1190).
    fc.assert(
      fc.property(
        dstOrCalendarDayArb,
        fc.integer({ min: 1, max: 30 }),
        fc.integer({ min: 2, max: 20 }),
        allOffsetZoneArb,
        fc.boolean(),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 3, maxLength: 3 }),
        (endedStartDay, endedSpanDays, gapDays, timeZone, useDayEnd, permKeys) => {
          const endedEndDay = addPlanningDays(endedStartDay, endedSpanDays);
          const laterStartDay = addPlanningDays(endedEndDay, gapDays);
          const laterEndDay = addPlanningDays(laterStartDay, 45);
          const thirdStartDay = addPlanningDays(laterEndDay, 5);
          // Pick a calendar day strictly inside (endedEndDay, laterStartDay)
          const gapDay = addPlanningDays(endedEndDay, 1);

          const endedTerm: MeetingTermWindow = {
            id: "ended-term",
            schoolYear: "25-26",
            quarter: "Q1",
            name: "25-26 Q1",
            active: false,
            startDate: new Date(`${endedStartDay}T00:00:00.000Z`),
            endDate: new Date(`${endedEndDay}T00:00:00.000Z`),
            createdAt: new Date(`${endedStartDay}T00:00:00.000Z`),
          };
          const laterTerm: MeetingTermWindow = {
            id: "later-term",
            schoolYear: "25-26",
            quarter: "Q2",
            name: "25-26 Q2",
            active: true,
            startDate: new Date(`${laterStartDay}T00:00:00.000Z`),
            endDate: new Date(`${laterEndDay}T00:00:00.000Z`),
            createdAt: new Date(`${laterStartDay}T00:00:00.000Z`),
          };
          const thirdTerm: MeetingTermWindow = {
            id: "third-term",
            schoolYear: "25-26",
            quarter: "Q3",
            name: "25-26 Q3",
            active: false,
            startDate: new Date(`${thirdStartDay}T00:00:00.000Z`),
            endDate: null,
            createdAt: new Date(`${thirdStartDay}T00:00:00.000Z`),
          };

          const gapInstant = useDayEnd
            ? programDayEnd(gapDay, timeZone)
            : programDayStart(gapDay, timeZone);
          const terms = permuteWithKeys(
            [endedTerm, laterTerm, thirdTerm],
            permKeys,
          );
          const resolved = resolveTermForMeetingDate(gapInstant, terms, {
            timeZone,
          });
          expect(resolved?.id).not.toBe("ended-term");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // resolveEffectiveMeetingStatus properties
    fc.assert(
      fc.property(
        fc.option(fc.constantFrom("PRESENT", "ABSENT", "EXCUSED"), {
          nil: undefined,
        }),
        fc.constantFrom("ACTIVE", "INACTIVE"),
        fc.constantFrom<"none" | "omitted" | "before" | "after">(
          "none",
          "omitted",
          "before",
          "after",
        ),
        boundedDateArb,
        fc.boolean(),
        (recordedStatus, status, accountKind, meetingDate, meetingInPast) => {
          const now = new Date(
            meetingDate.getTime() + (meetingInPast ? 60_000 : -60_000),
          );
          const tutor: MeetingTutorAccountInfo = {
            status,
            user:
              accountKind === "none"
                ? null
                : accountKind === "omitted"
                  ? undefined
                  : accountKind === "before"
                    ? { createdAt: new Date(meetingDate.getTime() - 60_000) }
                    : { createdAt: new Date(meetingDate.getTime() + 60_000) },
          };

          const resolved = resolveEffectiveMeetingStatus(
            recordedStatus,
            tutor,
            meetingDate,
            now,
          );

          if (recordedStatus) {
            expect(resolved).toEqual({
              status: recordedStatus,
              autoExemptReason: null,
              isRecorded: true,
            });
          } else if (status !== "ACTIVE") {
            expect(resolved).toEqual({
              status: undefined,
              autoExemptReason: "inactive",
              isRecorded: false,
            });
          } else if (
            (accountKind === "none" && meetingInPast) ||
            accountKind === "after"
          ) {
            expect(resolved).toEqual({
              status: "EXEMPT",
              autoExemptReason: "no_account_at_meeting",
              isRecorded: false,
            });
          } else {
            expect(resolved).toEqual({
              status: undefined,
              autoExemptReason: null,
              isRecorded: false,
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("period algebra (school years, quarters/semesters, nextPeriod, graduationYear) and meetingPeriodsOverlap satisfy exact algebraic laws", () => {
    fc.assert(
      fc.property(
        schoolYearArb,
        quarterArb,
        semesterArb,
        fc.integer({ min: 6, max: 12 }),
        (sy, quarter, semester, grade) => {
          // School year bijection
          expect(isSchoolYear(sy)).toBe(true);
          expect(isSchoolYear(nextSchoolYear(sy))).toBe(true);
          expect(isSchoolYear(prevSchoolYear(sy))).toBe(true);
          expect(prevSchoolYear(nextSchoolYear(sy))).toBe(sy);
          expect(nextSchoolYear(prevSchoolYear(sy))).toBe(sy);

          // Quarter <-> Semester bijection
          expect(semesterQuarters(quarterSemester(quarter))).toContain(quarter);
          expect(semesterQuarters(semester).length).toBe(2);
          for (const q of semesterQuarters(semester)) {
            expect(quarterSemester(q)).toBe(semester);
          }

          // nextPeriod 4-step quarter cycle & 2-step semester cycle
          const start: Period = { schoolYear: sy, quarter };
          const step1 = nextPeriod(start, false);
          expect(crossesYear(start, step1)).toBe(quarter === "Q4");
          expect(crossesSemester(start, step1)).toBe(
            quarter === "Q2" || quarter === "Q4",
          );
          const after4 = nextPeriod(
            nextPeriod(nextPeriod(step1, false), false),
            false,
          );
          expect(after4).toEqual({ schoolYear: nextSchoolYear(sy), quarter });

          const sem1 = nextPeriod(start, true);
          expect(crossesSemester(start, sem1)).toBe(true);
          const sem2 = nextPeriod(sem1, true);
          expect(sem2.quarter).toBe(quarterSemester(quarter) === "S1" ? "Q1" : "Q3");

          // graduationYear monotonicity
          expect(graduationYear(12, sy)).toBe(schoolYearEndYear(sy));
          expect(graduationYear(grade, sy) - graduationYear(grade + 1, sy)).toBe(1);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const periodKeyArb = fc
      .tuple(schoolYearArb, fc.constantFrom("Q1", "Q2", "Q3", "Q4", "S1", "S2"))
      .map(([sy, p]) => `${sy}:${p}`);

    fc.assert(
      fc.property(periodKeyArb, periodKeyArb, (a, b) => {
        expect(meetingPeriodsOverlap(a, b)).toBe(meetingPeriodsOverlap(b, a));
        expect(meetingPeriodsOverlap(a, a)).toBe(true);
        expect(meetingPeriodsOverlap(a, undefined)).toBe(false);
        expect(meetingPeriodsOverlap("unassigned", a)).toBe(false);

        const [syA, pA] = a.split(":");
        const [syB, pB] = b.split(":");
        if (syA !== syB) {
          expect(meetingPeriodsOverlap(a, b)).toBe(false);
        } else if (pA === "S1" && (pB === "Q1" || pB === "Q2")) {
          expect(meetingPeriodsOverlap(a, b)).toBe(true);
        } else if (pA === "S1" && (pB === "Q3" || pB === "Q4" || pB === "S2")) {
          expect(meetingPeriodsOverlap(a, b)).toBe(false);
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 10. Awaiting schedules, mutual availability, RFC 5545 ICS folding, recruitment windows & participant overlap (3993807e7, 1e1a6836f / #101, 1ac5b71ed)
// ============================================================================
describe("10. Awaiting schedules, mutual availability, RFC 5545 ICS folding, recruitment windows & participant overlap (3993807e7, 1e1a6836f / #101, 1ac5b71ed)", () => {
  it("pairingScheduleText isolates awaiting schedules and pairingScheduleSortValue preserves lexicographic (day, start, end) order", () => {
    fc.assert(
      fc.property(
        validIntervalArb,
        validIntervalArb,
        fc.constantFrom("Awaiting schedule", "待安排"),
        (a, b, awaiting) => {
          expect(
            pairingScheduleText({ ...a, scheduleConfirmed: false }, awaiting),
          ).toBe(awaiting);
          expect(
            pairingScheduleSortValue({ ...a, scheduleConfirmed: false }),
          ).toBe("");

          const text = pairingScheduleText(
            { ...a, scheduleConfirmed: true },
            awaiting,
            "en",
          );
          expect(text).toContain(`${minToHm(a.startMin)}–${minToHm(a.endMin)}`);

          const sortA = pairingScheduleSortValue({ ...a, scheduleConfirmed: true });
          const sortB = pairingScheduleSortValue({ ...b, scheduleConfirmed: true });
          expect(typeof sortA).toBe("number");
          expect(typeof sortB).toBe("number");
          const lex =
            a.dayOfWeek - b.dayOfWeek ||
            a.startMin - b.startMin ||
            a.endMin - b.endMin;
          if (lex < 0) expect(Number(sortA)).toBeLessThan(Number(sortB));
          else if (lex > 0) expect(Number(sortA)).toBeGreaterThan(Number(sortB));
          else expect(sortA).toBe(sortB);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("rankMutualAvailability is invariant to unpublished slot IDs, ranks mutual slots first, and preserves input array", () => {
    const catalogSlotsArb = fc
      .uniqueArray(safeIdArb(3, 8), { minLength: 1, maxLength: 8 })
      .chain((ids) =>
        fc.tuple(
          ...ids.map((id) =>
            fc.record({
              id: fc.constant(`slot_${id}`),
              dayOfWeek: weekdayArb,
              startMin: fc.integer({ min: 480, max: 1100 }),
              endMin: fc.integer({ min: 1101, max: 1300 }),
            }),
          ),
        ),
      );

    fc.assert(
      fc.property(
        catalogSlotsArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 8, maxLength: 8 }),
        fc.array(safeIdArb(3, 8), { minLength: 1, maxLength: 4 }),
        (slots, permKeys, bogusIds) => {
          const unpublished = bogusIds.map((id) => `unpub_${id}`);
          const slotIds = slots.map((s) => s.id);
          const tutorSlotIds = slotIds.filter((_, i) => i % 2 === 0);
          const tutees = [
            { id: "s1", slotIds: slotIds.filter((_, i) => i % 2 === 0) },
            { id: "s2", slotIds: slotIds.filter((_, i) => i < 3) },
          ];

          const originalOrder = slots.map((s) => s.id);
          const baseline = rankMutualAvailability({
            slots,
            tutorSlotIds,
            tutees,
          });
          expect(slots.map((s) => s.id)).toEqual(originalOrder);

          // Adding unpublished slot IDs changes nothing
          const withUnpublished = rankMutualAvailability({
            slots: permuteWithKeys(slots, permKeys),
            tutorSlotIds: [...tutorSlotIds, ...unpublished],
            tutees: tutees.map((t) => ({
              ...t,
              slotIds: [...t.slotIds, ...unpublished],
            })),
          });
          expect(withUnpublished).toEqual(baseline);

          // Mutual-first ranking invariant
          let seenNonMutual = false;
          for (const entry of baseline.ranked) {
            if (!entry.mutual) seenNonMutual = true;
            else expect(seenNonMutual).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("renderSessionCalendar folds every line at <= 75 UTF-8 octets without splitting CJK/emoji code points and rejects invalid/duplicate events", () => {
    const richTextArb = fc.string({
      unit: fc.constantFrom(
        "A",
        "b",
        "1",
        " ",
        ",",
        ";",
        "\\",
        "\n",
        "数",
        "学",
        "辅",
        "导",
        "室",
        "📚",
        "🧮",
        "🏫",
      ),
      minLength: 20,
      maxLength: 120,
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(4, 16), { minLength: 1, maxLength: 4 }),
        richTextArb,
        boundedDateArb,
        fc.integer({ min: 0, max: 10 }),
        fc.boolean(),
        (uids, location, startsAt, revision, cancelled) => {
          const events: SessionCalendarEvent[] = uids.map((uid, idx) => ({
            uid: `${uid}-${idx}-课程📚`,
            revision,
            startsAt,
            endsAt: new Date(startsAt.getTime() + 45 * 60_000),
            updatedAt: startsAt,
            cancelled,
            location,
          }));
          const ics = renderSessionCalendar(events);
          expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
          expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);

          const rawLines = ics.slice(0, -2).split("\r\n");
          for (const line of rawLines) {
            expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
            // Round-tripping through UTF-8 verifies no code point or surrogate pair was split
            expect(Buffer.from(line, "utf8").toString("utf8")).toBe(line);
          }

          // Duplicate UID rejection
          const first = events[0];
          if (first) {
            expect(() => renderSessionCalendar([first, first])).toThrow();
            expect(() =>
              renderSessionCalendar([{ ...first, uid: "" }]),
            ).toThrow();
            expect(() =>
              renderSessionCalendar([{ ...first, revision: -1 }]),
            ).toThrow();
            expect(() =>
              renderSessionCalendar([{ ...first, endsAt: first.startsAt }]),
            ).toThrow();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("recruitmentStatus enforces inclusive-open / exclusive-close boundaries and sameNextRecruitmentTarget is sensitive to every field", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: 60_000, max: 7 * 86_400_000 }),
        fc.boolean(),
        (opensAt, durationMs, enabled) => {
          const closesAt = new Date(opensAt.getTime() + durationMs);
          const win: RecruitmentWindow = {
            enabled,
            opensAt,
            closesAt,
            previewUrl: null,
          };

          if (!enabled) {
            expect(recruitmentStatus(win, opensAt.getTime())).toBe("paused");
            return;
          }
          expect(recruitmentStatus(win, opensAt.getTime() - 1)).toBe("scheduled");
          expect(recruitmentStatus(win, opensAt.getTime())).toBe("open");
          expect(recruitmentStatus(win, closesAt.getTime() - 1)).toBe("open");
          expect(recruitmentStatus(win, closesAt.getTime())).toBe("ended");
          expect(recruitmentStatus(win, closesAt.getTime() + 1)).toBe("ended");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const targetArb: fc.Arbitrary<NextRecruitmentTarget> = fc.record({
      sourceTermId: safeIdArb(2, 10),
      sourceSchoolYear: schoolYearArb,
      sourceQuarter: quarterArb,
      destinationSchoolYear: schoolYearArb,
      destinationQuarter: quarterArb,
      semesterMode: fc.boolean(),
      modeRevision: fc.integer({ min: 0, max: 20 }),
    });

    fc.assert(
      fc.property(targetArb, targetArb, (a, b) => {
        expect(sameNextRecruitmentTarget(a, a)).toBe(true);
        expect(sameNextRecruitmentTarget(a, b)).toBe(
          sameNextRecruitmentTarget(b, a),
        );
        expect(
          sameNextRecruitmentTarget(a, { ...a, sourceTermId: `${a.sourceTermId}_x` }),
        ).toBe(false);
        expect(
          sameNextRecruitmentTarget(a, {
            ...a,
            sourceSchoolYear: nextSchoolYear(a.sourceSchoolYear),
          }),
        ).toBe(false);
        expect(
          sameNextRecruitmentTarget(a, {
            ...a,
            destinationSchoolYear: nextSchoolYear(a.destinationSchoolYear),
          }),
        ).toBe(false);
        expect(
          sameNextRecruitmentTarget(a, {
            ...a,
            sourceQuarter: a.sourceQuarter === "Q1" ? "Q2" : "Q1",
          }),
        ).toBe(false);
        expect(
          sameNextRecruitmentTarget(a, {
            ...a,
            destinationQuarter: a.destinationQuarter === "Q1" ? "Q2" : "Q1",
          }),
        ).toBe(false);
        expect(
          sameNextRecruitmentTarget(a, { ...a, semesterMode: !a.semesterMode }),
        ).toBe(false);
        expect(
          sameNextRecruitmentTarget(a, { ...a, modeRevision: a.modeRevision + 1 }),
        ).toBe(false);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("participantsOverlap is symmetric with cross-role user aliasing and capturePublicationNotice deeply freezes against caller mutations", () => {
    fc.assert(
      fc.property(
        safeIdArb(2, 8),
        safeIdArb(2, 8),
        fc.array(safeIdArb(2, 8), { minLength: 0, maxLength: 3 }),
        fc.array(safeIdArb(2, 8), { minLength: 0, maxLength: 3 }),
        safeIdArb(2, 8),
        (tutorA, tutorB, tuteesA, tuteesB, sharedUserId) => {
          const emptyKeys = {
            tutor: new Map<string, string>(),
            tutee: new Map<string, string>(),
          };

          // Symmetry and checker parity
          const ab = participantsOverlap(emptyKeys, tutorA, tuteesA, tutorB, tuteesB);
          const ba = participantsOverlap(emptyKeys, tutorB, tuteesB, tutorA, tuteesA);
          expect(ab).toBe(ba);
          expect(
            createParticipantOverlapChecker(emptyKeys, tutorA, tuteesA)(
              tutorB,
              tuteesB,
            ),
          ).toBe(ab);

          // Unmapped tutor ID vs identical raw tutee ID do not falsely collide across roles
          expect(
            participantsOverlap(emptyKeys, "same-id", [], "other-tutor", ["same-id"]),
          ).toBe(false);

          // Cross-role aliasing via canonical user key DOES detect overlap even with disjoint raw IDs
          const aliasedKeys = {
            tutor: new Map<string, string>([["tutor-only", `user:${sharedUserId}`]]),
            tutee: new Map<string, string>([["tutee-only", `user:${sharedUserId}`]]),
          };
          expect(
            participantsOverlap(
              aliasedKeys,
              "tutor-only",
              [],
              "distinct-tutor",
              ["tutee-only"],
            ),
          ).toBe(true);
          expect(
            participantsOverlap(
              aliasedKeys,
              "distinct-tutor",
              ["tutee-only"],
              "tutor-only",
              [],
            ),
          ).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        safeIdArb(2, 10),
        ianaTimeZoneArb,
        fc.array(subjectTokenArb, { minLength: 1, maxLength: 3 }),
        fc.array(shortTuteeIdArb, { minLength: 1, maxLength: 3 }),
        boundedDateArb,
        fc.option(isoDateKeyArb, { nil: undefined }),
        (tutorId, timeZone, subjects, tuteeIds, startsAt, pauseStart) => {
          const endsAt = new Date(startsAt.getTime() + 45 * 60_000);
          const expectedStartIso = startsAt.toISOString();
          const expectedEndIso = endsAt.toISOString();
          const mutableSubjects: string[] = [...subjects];
          const mutableTuteeIds: string[] = [...tuteeIds];
          const mutablePause = pauseStart
            ? { pauseStartDate: pauseStart, pauseEndDate: addPlanningDays(pauseStart, 2) }
            : undefined;

          const input: PublicationNoticeInput = {
            tutorId,
            timeZone,
            subjects: mutableSubjects,
            cohort: {
              id: "coh-1",
              version: 2,
              startsAt,
              endsAt,
              roomId: "room-1",
              online: false,
            },
            tuteeIds: mutableTuteeIds,
            event: mutablePause ? "cancelled" : "schedule_updated",
            tutoringPause: mutablePause,
          };

          const captured = capturePublicationNotice(input);

          // Mutate every mutable caller-owned reference after capture
          mutableSubjects.push("MUTATED");
          mutableTuteeIds.push("MUTATED");
          startsAt.setTime(0);
          endsAt.setTime(0);
          if (mutablePause) {
            mutablePause.pauseStartDate = "1999-01-01";
          }

          expect(Object.isFrozen(captured)).toBe(true);
          expect(Object.isFrozen(captured.subjects)).toBe(true);
          expect(Object.isFrozen(captured.cohort)).toBe(true);
          expect(Object.isFrozen(captured.tuteeIds)).toBe(true);
          expect(captured.subjects).toEqual(subjects);
          expect(captured.tuteeIds).toEqual(tuteeIds);
          expect(captured.cohort.startsAt).toBe(expectedStartIso);
          expect(captured.cohort.endsAt).toBe(expectedEndIso);
          if (pauseStart) {
            expect(Object.isFrozen(captured.tutoringPause)).toBe(true);
            expect(captured.tutoringPause?.pauseStartDate).toBe(pauseStart);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("room-schedule-summary preserves overlap symmetry, catalog slot partition conservation, and shared-rule invariants", () => {
    const intervalArb = fc
      .tuple(
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 480, max: 1140 }),
        fc.integer({ min: 15, max: 180 }),
      )
      .map(([dayOfWeek, startMin, duration]) => ({
        dayOfWeek,
        startMin,
        endMin: startMin + duration,
      }));

    fc.assert(
      fc.property(intervalArb, intervalArb, (a, b) => {
        const overlaps = blockOverlapsSlot(a, b);
        expect(overlaps).toBe(blockOverlapsSlot(b, a));
        expect(overlaps).toBe(
          a.dayOfWeek === b.dayOfWeek &&
            a.startMin < b.endMin &&
            a.endMin > b.startMin,
        );
        // Touching endpoints never overlap
        expect(
          blockOverlapsSlot(a, {
            dayOfWeek: a.dayOfWeek,
            startMin: a.endMin,
            endMin: a.endMin + 30,
          }),
        ).toBe(false);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const slotArb = fc
      .tuple(safeIdArb(2, 8), intervalArb, fc.boolean())
      .map(([id, iv, active]) => ({
        id,
        label: `Slot ${id}`,
        ...iv,
        active,
      }));
    const blockArb = fc
      .tuple(
        safeIdArb(2, 8),
        intervalArb,
        fc.option(fc.constantFrom("Exam", "  Exam  ", "Maintenance", "   "), {
          nil: null,
        }),
      )
      .map(([id, iv, reason]) => ({ id, ...iv, reason }));

    fc.assert(
      fc.property(
        fc.uniqueArray(slotArb, { selector: (s) => s.id, maxLength: 10 }),
        fc.uniqueArray(blockArb, { selector: (b) => b.id, maxLength: 8 }),
        fc.boolean(),
        (slots, unavailabilities, restrictToAllowedSlots) => {
          const allowedSlots = slots
            .filter((_, i) => i % 2 === 0)
            .map((s) => ({ slotId: s.id }));
          const summary = summarizeRoomCatalogSlots(
            { restrictToAllowedSlots, allowedSlots, unavailabilities },
            slots,
          );
          const activeSlots = slots.filter((s) => s.active);
          const allowedIdSet = new Set(allowedSlots.map((a) => a.slotId));
          const activeAllowedCount = activeSlots.filter(
            (s) => !restrictToAllowedSlots || allowedIdSet.has(s.id),
          ).length;
          expect(summary.activeTotal).toBe(activeSlots.length);
          expect(summary.openCount + summary.blockedCount).toBe(
            activeAllowedCount,
          );
          for (const st of summary.visibleSlots) {
            expect(st.effectiveOpen).toBe(
              st.slot.active && st.allowed && !st.blocked,
            );
            expect(st.reasons).toEqual(slotBlockingReasons(st.blockers));
            // Reasons are trimmed, non-empty, and deduplicated
            expect(new Set(st.reasons).size).toBe(st.reasons.length);
            for (const r of st.reasons) expect(r).toBe(r.trim());
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.array(blockArb, { minLength: 0, maxLength: 6 }),
        fc.integer({ min: 1, max: 4 }),
        (sharedBlocks, roomCount) => {
          const rooms = Array.from({ length: roomCount }, (_, idx) => ({
            id: `room-${idx}`,
            name: `Room ${idx}`,
            unavailabilities: sharedBlocks.map((b, bi) => ({
              ...b,
              id: `b-${idx}-${bi}`,
            })),
          }));
          const rules = summarizeSharedRoomRules(rooms);
          if (roomCount < 2) {
            expect(rules).toEqual([]);
          } else {
            for (const rule of rules) {
              expect(rule.roomIds.length).toBeGreaterThanOrEqual(2);
              expect(rule.allRooms).toBe(rule.roomIds.length === roomCount);
              expect(rule.roomNames.length).toBe(rule.roomIds.length);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  // Regression invariant (#1104): atomic combined-group restoration never restores
  // a partial subset into needsRepair, rejects any failed requested member or newly
  // joined uncovered subject, and accepts every coherent eligible combined group.
  it("#1104 isCombinedGroupRestorationEligible preserves group eligibility and atomicity", () => {
    const subjectArb = fc.constantFrom("Math", "Physics", "Chemistry", "English");
    const peerArb = fc.constantFrom("peer-1", "peer-2", "peer-3");

    // Property 1: Soundness — whenever true, simulated post-restoration group is
    // eligible, non-needsRepair, and omits zero requested live members.
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 7 }),
        fc.array(
          fc.record({
            subject: subjectArb,
            peers: fc.uniqueArray(peerArb, { maxLength: 3 }),
            scheduleConfirmed: fc.boolean(),
            startMin: fc.constantFrom(540, 600),
            requested: fc.boolean(),
            eligible: fc.boolean(),
          }),
          { minLength: 1, maxLength: 7 },
        ),
        (count, specs) => {
          const slice = specs.slice(0, Math.max(1, Math.min(count, specs.length)));
          const liveMembers: CombinedGroupRestorationMember[] = slice.map(
            (spec, idx) => ({
              id: `p-${idx}`,
              groupId: "g-1",
              tutorId: "tutor-1",
              termId: "term-1",
              subject: spec.subject,
              scheduleConfirmed: spec.scheduleConfirmed,
              dayOfWeek: 1,
              startMin: spec.startMin,
              endMin: spec.startMin + 45,
              roomId: spec.scheduleConfirmed ? "room-1" : null,
              timeSlotId: spec.scheduleConfirmed ? "slot-1" : null,
              group: { primaryPairingId: "p-0" },
              tutees: spec.peers.map((tuteeId) => ({ tuteeId })),
            }),
          );
          const requestedPairingIds = new Set(
            liveMembers
              .filter((_, idx) => slice[idx]!.requested)
              .map((m) => m.id),
          );
          const eligibleCandidateIds = new Set(
            liveMembers
              .filter((_, idx) => slice[idx]!.requested && slice[idx]!.eligible)
              .map((m) => m.id),
          );

          const ok = isCombinedGroupRestorationEligible({
            tuteeId: "restored-tutee",
            requestedPairingIds,
            eligibleCandidateIds,
            liveMembers,
          });

          if (ok) {
            expect(liveMembers.length).toBeGreaterThanOrEqual(2);
            expect(liveMembers.length).toBeLessThanOrEqual(6);
            for (const reqId of requestedPairingIds) {
              expect(eligibleCandidateIds.has(reqId)).toBe(true);
            }
            const post = liveMembers.map((member) =>
              eligibleCandidateIds.has(member.id)
                ? {
                    ...member,
                    tutees: [...member.tutees, { tuteeId: "restored-tutee" }],
                  }
                : member,
            );
            expect(pairingGroupEligibility(post).eligible).toBe(true);
            const entries = pairingEntries(post);
            expect(entries).toHaveLength(1);
            expect(entries[0]!.groupStatus).not.toBe("needsRepair");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Property 2 & 3: Coherent 2..6-member groups accept full restoration, reject
    // any partial member failure, and reject when a fresh uncovered subject joins.
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom("Math", "Physics", "Chemistry", "Biology", "History"), {
          minLength: 2,
          maxLength: 5,
        }),
        fc.boolean(),
        fc.integer({ min: 0, max: 4 }),
        (subjects, scheduled, dropIdxRaw) => {
          const dropIdx = dropIdxRaw % subjects.length;
          const liveMembers: CombinedGroupRestorationMember[] = subjects.map(
            (subject, idx) => ({
              id: `p-${idx}`,
              groupId: "g-1",
              tutorId: "tutor-1",
              termId: "term-1",
              subject,
              scheduleConfirmed: scheduled,
              dayOfWeek: 1,
              startMin: 540,
              endMin: 585,
              roomId: scheduled ? "room-1" : null,
              timeSlotId: scheduled ? "slot-1" : null,
              group: { primaryPairingId: "p-0" },
              tutees: [{ tuteeId: "peer-1" }],
            }),
          );
          const allIds = new Set(liveMembers.map((m) => m.id));

          // Complete restoration succeeds
          expect(
            isCombinedGroupRestorationEligible({
              tuteeId: "restored-tutee",
              requestedPairingIds: allIds,
              eligibleCandidateIds: allIds,
              liveMembers,
            }),
          ).toBe(true);

          // Partial member failure always fails atomically
          const partialIds = new Set(allIds);
          partialIds.delete(`p-${dropIdx}`);
          expect(
            isCombinedGroupRestorationEligible({
              tuteeId: "restored-tutee",
              requestedPairingIds: allIds,
              eligibleCandidateIds: partialIds,
              liveMembers,
            }),
          ).toBe(false);

          // Fresh uncovered subject joining while removed always fails atomically
          const withAddedSubject: CombinedGroupRestorationMember[] = [
            ...liveMembers,
            {
              id: "p-added",
              groupId: "g-1",
              tutorId: "tutor-1",
              termId: "term-1",
              subject: "NewUncoveredSubject",
              scheduleConfirmed: scheduled,
              dayOfWeek: 1,
              startMin: 540,
              endMin: 585,
              roomId: scheduled ? "room-1" : null,
              timeSlotId: scheduled ? "slot-1" : null,
              group: { primaryPairingId: "p-0" },
              tutees: [{ tuteeId: "peer-1" }],
            },
          ];
          expect(
            isCombinedGroupRestorationEligible({
              tuteeId: "restored-tutee",
              requestedPairingIds: allIds,
              eligibleCandidateIds: allIds,
              liveMembers: withAddedSubject,
            }),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 19. Session notice role routing, pairing-group cutoff/room release, dirty-trigger
//     routes, and worker wake/backoff arbitration (#1029, #1062, #1071, #1072)
// ============================================================================
describe("19. Session notice routing, pairing-group cutoff/release, dirty routes, and worker wakeups (#1029, #1062, #1071, #1072)", () => {
  it("resolveSessionNoticeRecipientRole/Destination enforces responseActorKey > context.recipientRole > trailing dedupeKey and never misroutes tutee notices (#1029)", () => {
    const roleArb = fc.constantFrom<"tutor" | "tutee">("tutor", "tutee");
    const nonColonIdArb = safeIdArb(1, 16);
    const dedupePrefixArb = fc.array(
      fc.oneof(nonColonIdArb, fc.constantFrom("cohort", "suggestion", "tutor", "tutee")),
      { minLength: 1, maxLength: 4 },
    );

    fc.assert(
      fc.property(
        fc.option(fc.tuple(roleArb, nonColonIdArb), { nil: null }),
        fc.option(
          fc.oneof(roleArb, fc.constantFrom("admin", "", "TUTOR", "TUTEE", null, 42)),
          { nil: undefined },
        ),
        fc.option(fc.tuple(dedupePrefixArb, roleArb, nonColonIdArb), { nil: null }),
        (responsePair, rawContextRole, dedupeParts) => {
          const responseActorKey = responsePair
            ? `${responsePair[0]}:${responsePair[1]}`
            : null;
          const context =
            rawContextRole === undefined ? {} : { recipientRole: rawContextRole };
          const dedupeKey = dedupeParts
            ? `${dedupeParts[0].join(":")}:${dedupeParts[1]}:${dedupeParts[2]}`
            : "opaque-legacy-key";

          const expectedRole = responsePair
            ? responsePair[0]
            : rawContextRole === "tutor" || rawContextRole === "tutee"
              ? rawContextRole
              : dedupeParts
                ? dedupeParts[1]
                : null;

          expect(
            resolveSessionNoticeRecipientRole({
              responseActorKey,
              context,
              dedupeKey,
            }),
          ).toBe(expectedRole);

          expect(
            resolveSessionNoticeDestination({
              responseActorKey,
              context,
              dedupeKey,
            }),
          ).toBe(
            expectedRole === "tutor"
              ? "/schedule#sessions"
              : "/student?view=schedule#sessions",
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolvePairingGroupScheduleTransition and partitionReleasedPairingIds uphold cutoff and AUTO/NONE room-clear invariants (#1062)", () => {
    const slotArb = fc.record({
      id: safeIdArb(2, 10),
      dayOfWeek: weekdayArb,
      startMin: fc.integer({ min: 480, max: 1080 }),
      endMin: fc.integer({ min: 525, max: 1140 }),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(2, 8), { minLength: 2, maxLength: 5 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.option(slotArb, { nil: undefined }),
        fc.boolean(),
        fc.option(isoDateKeyArb, { nil: null }),
        isoDateKeyArb,
        fc.array(fc.integer({ min: 0, max: 100 }), { minLength: 2, maxLength: 5 }),
        (
          baseIds,
          hasExistingGroup,
          existingGroupConfirmed,
          primaryConfirmed,
          slot,
          retainScheduleFlag,
          priorEffectiveFrom,
          cutoffDate,
          permKeys,
        ) => {
          const primary = {
            dayOfWeek: 1,
            startMin: 900,
            endMin: 960,
            timeSlotId: "slot-primary",
            scheduleConfirmed: primaryConfirmed,
            scheduleEffectiveFrom: priorEffectiveFrom,
          };
          // Test both permuted identical membership and modified membership.
          const permuted = permuteWithKeys(baseIds, permKeys);
          const sameMembershipRes = resolvePairingGroupScheduleTransition(
            {
              existingGroup: hasExistingGroup
                ? { pairingIds: baseIds, scheduleConfirmed: existingGroupConfirmed }
                : undefined,
              nextPairingIds: permuted,
              primary,
              slot,
              retainSchedule: retainScheduleFlag,
            },
            cutoffDate,
          );

          expect(sameMembershipRes.unchangedMembership).toBe(hasExistingGroup);
          const wasConfirmed =
            hasExistingGroup && existingGroupConfirmed && primaryConfirmed;
          const nextConfirmed = Boolean(slot) || retainScheduleFlag;
          const matchesPrimaryClock =
            retainScheduleFlag ||
            (slot?.dayOfWeek === primary.dayOfWeek &&
              slot.startMin === primary.startMin &&
              slot.endMin === primary.endMin);

          expect(sameMembershipRes.sameExistingSchedule).toBe(
            wasConfirmed && nextConfirmed && matchesPrimaryClock,
          );
          expect(sameMembershipRes.needsRecurringCutoff).toBe(
            wasConfirmed && nextConfirmed && !matchesPrimaryClock,
          );
          if (sameMembershipRes.sameExistingSchedule) {
            expect(sameMembershipRes.schedule.scheduleEffectiveFrom).toBe(
              priorEffectiveFrom,
            );
          } else if (sameMembershipRes.needsRecurringCutoff) {
            expect(sameMembershipRes.schedule.scheduleEffectiveFrom).toBe(
              cutoffDate,
            );
          } else {
            expect(sameMembershipRes.schedule.scheduleEffectiveFrom).toBeNull();
          }

          // Membership change never triggers recurring cutoff.
          const changedMembershipRes = resolvePairingGroupScheduleTransition(
            {
              existingGroup: hasExistingGroup
                ? { pairingIds: baseIds, scheduleConfirmed: existingGroupConfirmed }
                : undefined,
              nextPairingIds: [...baseIds, "extra-pairing-id"],
              primary,
              slot,
              retainSchedule: false,
            },
            cutoffDate,
          );
          expect(changedMembershipRes.unchangedMembership).toBe(false);
          expect(changedMembershipRes.needsRecurringCutoff).toBe(false);
          expect(changedMembershipRes.schedule.scheduleEffectiveFrom).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const pairingReleaseArb = fc.record({
      id: safeIdArb(2, 10),
      groupId: fc.option(safeIdArb(2, 8), { nil: null }),
      roomMode: roomModeArb,
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(pairingReleaseArb, {
          selector: (p) => p.id,
          minLength: 0,
          maxLength: 12,
        }),
        fc.array(fc.boolean(), { minLength: 0, maxLength: 12 }),
        (pairings, regroupFlags) => {
          const regroupedIds = new Set(
            pairings
              .filter((_, i) => regroupFlags[i] === true)
              .map((p) => p.id),
          );
          const { keepRoomIds, clearRoomIds } = partitionReleasedPairingIds(
            pairings,
            regroupedIds,
          );
          const keepSet = new Set(keepRoomIds);
          const clearSet = new Set(clearRoomIds);

          // Disjointness and no duplicates
          expect(keepSet.size).toBe(keepRoomIds.length);
          expect(clearSet.size).toBe(clearRoomIds.length);
          for (const id of keepRoomIds) expect(clearSet.has(id)).toBe(false);

          // Exact partition of affected pairings according to roomMode
          for (const p of pairings) {
            const affected = p.groupId !== null || regroupedIds.has(p.id);
            const clears = shouldClearReleasedPairingRoom(p.roomMode);
            if (!affected) {
              expect(keepSet.has(p.id)).toBe(false);
              expect(clearSet.has(p.id)).toBe(false);
            } else if (clears) {
              expect(clearSet.has(p.id)).toBe(true);
              expect(keepSet.has(p.id)).toBe(false);
              expect(["AUTO", "NONE"]).toContain(p.roomMode);
            } else {
              expect(keepSet.has(p.id)).toBe(true);
              expect(clearSet.has(p.id)).toBe(false);
              expect(["FIXED", "LEGACY"]).toContain(p.roomMode);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("every write method on every SCHEDULING_DIRTY_SOURCE_MODELS entry wakes session_planning while reads emit nothing (#1071)", () => {
    const writeMethodArb = fc.constantFrom(...WRITE_METHODS);
    const readMethodArb = fc.constantFrom(
      "findUnique",
      "findFirst",
      "findMany",
      "count",
      "aggregate",
      "groupBy",
    );
    const dirtyModelArb = fc.constantFrom(...SCHEDULING_DIRTY_SOURCE_MODELS);

    fc.assert(
      fc.property(dirtyModelArb, writeMethodArb, readMethodArb, (model, writeMethod, readMethod) => {
        expect(isNotifyTrackedModel(model)).toBe(true);
        expect(notificationsForModelMutation(model, writeMethod, [])).toContainEqual({
          channel: "shbs_workers",
          payload: "session_planning",
        });
        expect(notificationsForModelMutation(model, readMethod, [])).toEqual([]);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("every write method on every SCHEDULE_MODELS entry (including sessionTuteeExcuse) emits shbs_schedule while reads emit nothing (#1448)", () => {
    const writeMethodArb = fc.constantFrom(...WRITE_METHODS);
    const readMethodArb = fc.constantFrom(
      "findUnique",
      "findFirst",
      "findMany",
      "count",
      "aggregate",
      "groupBy",
    );
    const scheduleModels = [...SCHEDULE_MODELS];
    expect(scheduleModels).toContain("sessionTuteeExcuse");
    const scheduleModelArb = fc.constantFrom(...scheduleModels);

    fc.assert(
      fc.property(scheduleModelArb, writeMethodArb, readMethodArb, (model, writeMethod, readMethod) => {
        expect(isNotifyTrackedModel(model)).toBe(true);
        expect(notificationsForModelMutation(model, writeMethod, [{}])).toContainEqual({
          channel: "shbs_schedule",
          payload: model,
        });
        expect(notificationsForModelMutation(model, readMethod, [{}])).toEqual([]);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolveWorkerWakeAfterTick and resolveStudentDeadlineWakeAfterTick preserve zero lost wakeups and clean shutdown across arbitrary interleavings (#1072)", () => {
    // 1. Algebraic equivalence and per-call invariants
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 50 }),
        fc.integer({ min: 0, max: 50 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 10_000_000 }),
        (
          tickWakeGeneration,
          delta,
          wakePending,
          shutdown,
          hasWorker,
          tickFailed,
          computedNextAllowedAt,
        ) => {
          const input = {
            tickWakeGeneration,
            currentWakeGeneration: tickWakeGeneration + delta,
            wakePending,
            shutdown,
            hasWorker,
            tickFailed,
            computedNextAllowedAt,
          };
          const refreshRes = resolveWorkerWakeAfterTick(input);
          const deadlineRes = resolveStudentDeadlineWakeAfterTick(input);

          expect(refreshRes).toEqual(deadlineRes);
          expect(refreshRes.wokeDuringTick).toBe(delta > 0);

          // Concurrent wake or tick failure MUST NEVER apply stale backoff
          if (delta > 0 || tickFailed) {
            expect(refreshRes.applyComputedBackoff).toBe(false);
            expect(refreshRes.nextAllowedAt).toBe(0);
          } else {
            expect(refreshRes.applyComputedBackoff).toBe(true);
            expect(refreshRes.nextAllowedAt).toBe(computedNextAllowedAt);
          }

          // Shutdown, stopped worker, or failed tick MUST NEVER schedule 0ms follow-up
          if (shutdown || !hasWorker || tickFailed) {
            expect(refreshRes.scheduleFollowUp).toBe(false);
          } else {
            expect(refreshRes.scheduleFollowUp).toBe(wakePending);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // 2. Stateful interleaving model: no immediate wake while active is ever lost until processed or stopped
    type Event =
      | { kind: "wake"; immediate: boolean }
      | { kind: "finishTick"; failed: boolean; computedBackoff: number }
      | { kind: "stop" };
    const eventArb: fc.Arbitrary<Event> = fc.oneof(
      fc.record({ kind: fc.constant("wake" as const), immediate: fc.boolean() }),
      fc.record({
        kind: fc.constant("finishTick" as const),
        failed: fc.boolean(),
        computedBackoff: fc.integer({ min: 60_000, max: 3_600_000 }),
      }),
      fc.record({ kind: fc.constant("stop" as const) }),
    );

    fc.assert(
      fc.property(fc.array(eventArb, { minLength: 1, maxLength: 30 }), (events) => {
        let running = true;
        let shutdown = false;
        let hasWorker = true;
        let wakeGeneration = 0;
        let tickWakeGeneration = 0;
        let wakePending = false;
        let nextAllowedAt = 0;
        let followUpScheduled = false;
        let sawWakeDuringActiveTick = false;

        for (const ev of events) {
          if (ev.kind === "wake") {
            wakeGeneration += 1;
            nextAllowedAt = 0;
            if (running) sawWakeDuringActiveTick = true;
            if (ev.immediate && hasWorker && !shutdown) {
              if (running) {
                wakePending = true;
              } else {
                running = true;
                tickWakeGeneration = wakeGeneration;
                wakePending = false;
                followUpScheduled = false;
                sawWakeDuringActiveTick = false;
              }
            }
          } else if (ev.kind === "stop") {
            shutdown = true;
            hasWorker = false;
            wakePending = false;
            followUpScheduled = false;
          } else if (ev.kind === "finishTick" && running) {
            const res = resolveWorkerWakeAfterTick({
              tickWakeGeneration,
              currentWakeGeneration: wakeGeneration,
              wakePending,
              shutdown,
              hasWorker,
              tickFailed: ev.failed,
              computedNextAllowedAt: ev.computedBackoff,
            });
            if (res.applyComputedBackoff) {
              nextAllowedAt = res.nextAllowedAt;
            }
            if (sawWakeDuringActiveTick) {
              // Stale sleep MUST NOT overwrite the cleared 0 timestamp
              expect(nextAllowedAt).toBe(0);
            }
            if (shutdown) {
              expect(res.scheduleFollowUp).toBe(false);
            }
            running = false;
            wakePending = false;
            sawWakeDuringActiveTick = false;
            followUpScheduled = res.scheduleFollowUp;
            if (followUpScheduled) {
              // Simulate the 0ms follow-up timer firing while still alive
              running = true;
              tickWakeGeneration = wakeGeneration;
              followUpScheduled = false;
            }
          }
        }
        if (shutdown) {
          expect(followUpScheduled).toBe(false);
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 20. Round-2 regression properties: pre-cutover timetable swaps (#1082) &
//     cross-role/shared-tutee weekly pairing conflict invariants (#1099)
// ============================================================================
describe("20. Round-2 scheduling invariants (#1082, #1099)", () => {
  it("timetableWeekdayMatchesPlan enforces baseline weekday on pre-cutover plans and suppresses closed/swapped days (#1082)", () => {
    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.option(weekdayArb, { nil: null }),
        fc.option(weekdayArb, { nil: null }),
        fc.boolean(),
        (originalDate, effectiveWeekday, scheduleDayOfWeek, preCutover) => {
          const baseline = baselineCalendarWeekday(originalDate);
          expect(baseline).toBeGreaterThanOrEqual(1);
          expect(baseline).toBeLessThanOrEqual(7);

          const matched = timetableWeekdayMatchesPlan(
            effectiveWeekday,
            originalDate,
            scheduleDayOfWeek,
            preCutover,
          );

          // Closed days (effectiveTimetableWeekday === null) are always suppressed.
          if (effectiveWeekday === null) {
            expect(matched).toBe(false);
            return;
          }

          if (preCutover) {
            // Pre-cutover plans ignore the pairing's future post-cutover weekday
            // and MUST match the original date's baseline weekday; any swap away
            // from baseline suppresses the session regardless of scheduleDayOfWeek.
            expect(matched).toBe(effectiveWeekday === baseline);
          } else {
            expect(matched).toBe(
              scheduleDayOfWeek !== null && effectiveWeekday === scheduleDayOfWeek,
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("findParticipantScheduleConflict is symmetric and catches shared-tutee and dual-role User overlaps (#1099)", () => {
    const unitArb = fc
      .record({
        id: safeIdArb(2, 10),
        termId: fc.constantFrom("term-1", "term-2"),
        tutorId: fc.constantFrom("t1", "t2", "t3"),
        tuteeIds: fc.uniqueArray(fc.constantFrom("s1", "s2", "s3", "s4"), {
          minLength: 0,
          maxLength: 3,
        }),
        dayOfWeek: weekdayArb,
        startMin: fc.integer({ min: 0, max: 1380 }),
        duration: fc.integer({ min: 15, max: 60 }),
        scheduleConfirmed: fc.boolean(),
      })
      .map(
        ({ duration, ...rest }): ParticipantPlannedSchedule => ({
          ...rest,
          endMin: Math.min(1440, rest.startMin + duration),
        }),
      );

    const keysArb: fc.Arbitrary<ParticipantIdentityMaps> = fc
      .tuple(
        fc.option(fc.constantFrom("u-dual-1", "u-dual-2"), { nil: undefined }),
        fc.option(fc.constantFrom("u-dual-1", "u-dual-2"), { nil: undefined }),
      )
      .map(([uForT1, uForS2]) => ({
        tutor: new Map(uForT1 ? [["t1", `user:${uForT1}`]] : []),
        tutee: new Map(uForS2 ? [["s2", `user:${uForS2}`]] : []),
      }));

    fc.assert(
      fc.property(
        unitArb,
        unitArb,
        keysArb,
        (a, b, keys) => {
          const bDistinct: ParticipantPlannedSchedule = {
            ...b,
            id: b.id === a.id ? `${b.id}-b` : b.id,
          };
          const ab = findParticipantScheduleConflict(a, [bDistinct], [], keys);
          const ba = findParticipantScheduleConflict(bDistinct, [a], [], keys);
          expect(Boolean(ab)).toBe(Boolean(ba));

          // Excluding the peer always suppresses the conflict.
          expect(
            findParticipantScheduleConflict(a, [bDistinct], [bDistinct.id], keys),
          ).toBeUndefined();

          const aKeys = scheduleParticipantKeys(a, keys);
          const bKeys = scheduleParticipantKeys(bDistinct, keys);
          const sharesParticipant = [...aKeys].some((k) => bKeys.has(k));
          const expectedConflict =
            a.scheduleConfirmed &&
            bDistinct.scheduleConfirmed &&
            a.termId === bDistinct.termId &&
            plannedIntervalsOverlap(a, bDistinct) &&
            sharesParticipant;
          expect(Boolean(ab)).toBe(expectedConflict);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 21. SessionNotice priority, delivery self-echo suppression, worker wake
//     arbitration, effective offer cutoff, and live hold predicates (#1007, #1009)
// ============================================================================
describe("21. SessionNotice priority, worker wakes, self-echo suppression, and offer hold guards (#1007, #1009)", () => {
  it("sessionNoticePriority strictly ranks actionable consent > standard updates > bulk informational notices (#1007)", () => {
    const actionableEventArb = fc.constantFrom(
      "proposed",
      "countered",
      "cancellation_proposed",
    );
    const standardEventArb = fc.constantFrom(
      "accepted",
      "autoaccepted",
      "response_accepted",
      "response_autoaccepted",
      "cancellation_response_accepted",
      "cancellation_response_autoaccepted",
      "cancellation_rejected",
      "split_requested",
      "split",
      "deadline_missed",
      "suggestion",
    );
    const bulkEventArb = fc.constantFrom(
      "schedule_updated",
      "cancelled",
      "expired",
      "stale",
    );

    fc.assert(
      fc.property(
        actionableEventArb,
        standardEventArb,
        bulkEventArb,
        fc.string({ minLength: 1, maxLength: 24 }),
        (actionableEvent, standardEvent, bulkEvent, arbitraryEvent) => {
          const actionablePrio = sessionNoticePriority(actionableEvent, {
            isActionable: true,
          });
          const defaultActionablePrio = sessionNoticePriority(actionableEvent);
          const nonActionableCopyPrio = sessionNoticePriority(actionableEvent, {
            isActionable: false,
          });
          const standardPrio = sessionNoticePriority(standardEvent, {
            isActionable: false,
          });
          const bulkPrio = sessionNoticePriority(bulkEvent, {
            isActionable: false,
          });

          expect(actionablePrio).toBe(SESSION_NOTICE_PRIORITY.ACTIONABLE);
          expect(defaultActionablePrio).toBe(SESSION_NOTICE_PRIORITY.ACTIONABLE);
          expect(nonActionableCopyPrio).toBe(SESSION_NOTICE_PRIORITY.STANDARD);
          expect(standardPrio).toBe(SESSION_NOTICE_PRIORITY.STANDARD);
          expect(bulkPrio).toBe(SESSION_NOTICE_PRIORITY.INFORMATIONAL);
          expect(actionablePrio).toBeGreaterThan(standardPrio);
          expect(standardPrio).toBeGreaterThan(bulkPrio);

          // Any notice explicitly marked isActionable: true gets highest priority.
          expect(
            sessionNoticePriority(arbitraryEvent, { isActionable: true }),
          ).toBe(SESSION_NOTICE_PRIORITY.ACTIONABLE);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolveSessionPlanningWakeAfterTick matches worker wake-arbitration invariants and never loses wakes (#1007)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 50 }),
        fc.integer({ min: 0, max: 50 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 10_000_000 }),
        (
          tickWakeGeneration,
          delta,
          wakePending,
          shutdown,
          hasWorker,
          tickFailed,
          computedNextIdleProbeAt,
        ) => {
          const res = resolveSessionPlanningWakeAfterTick({
            tickWakeGeneration,
            currentWakeGeneration: tickWakeGeneration + delta,
            wakePending,
            shutdown,
            hasWorker,
            tickFailed,
            computedNextIdleProbeAt,
          });

          expect(res.wokeDuringTick).toBe(delta > 0);
          if (delta > 0 || tickFailed) {
            expect(res.applyComputedBackoff).toBe(false);
            expect(res.nextIdleProbeAt).toBe(0);
          } else {
            expect(res.applyComputedBackoff).toBe(true);
            expect(res.nextIdleProbeAt).toBe(computedNextIdleProbeAt);
          }
          expect(res.scheduleFollowUp).toBe(
            !tickFailed && !shutdown && hasWorker && wakePending,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("notificationsForModelMutation suppresses SessionNotice lifecycle self-echoes and SessionPlanningResponse delivery stamps while preserving creates, retries, and decisions (#1007)", () => {
    const lifecycleStatusArb = fc.constantFrom(
      "SENDING",
      "SENT",
      "FAILED",
      "BLOCKED",
      "CANCELLED",
    );
    const updateMethodArb = fc.constantFrom(
      "update",
      "updateMany",
      "updateManyAndReturn",
    );
    const createMethodArb = fc.constantFrom(
      "create",
      "createMany",
      "createManyAndReturn",
      "upsert",
    );
    const decisionStateArb = fc.constantFrom("PENDING", "ACCEPTED", "REJECTED");

    fc.assert(
      fc.property(
        lifecycleStatusArb,
        updateMethodArb,
        createMethodArb,
        decisionStateArb,
        fc.boolean(),
        (lifecycleStatus, updateMethod, createMethod, decisionState, includeDeadline) => {
          // SessionNotice creates/upserts wake delivery only (never prep).
          const created = notificationsForModelMutation("sessionNotice", createMethod, [
            { data: { event: "proposed" } },
          ]);
          expect(created).toContainEqual({
            channel: "shbs_workers",
            payload: "session_planning_delivery",
          });
          expect(created).not.toContainEqual({
            channel: "shbs_workers",
            payload: "session_planning",
          });

          // SessionNotice lifecycle transitions emit no worker self-echo.
          const lifecycle = notificationsForModelMutation("sessionNotice", updateMethod, [
            { where: { id: "n1" }, data: { status: lifecycleStatus, leaseUntil: null } },
          ]);
          expect(lifecycle.filter((e) => e.channel === "shbs_workers")).toEqual([]);
          expect(lifecycle).toContainEqual({
            channel: "shbs_schedule",
            payload: "sessionNotice",
          });

          // SessionPlanningResponse delivery-only stamp suppresses session_planning wake.
          const stampData = includeDeadline
            ? { deliveredAt: new Date(1_700_000_000_000), deadline: new Date(1_700_086_400_000) }
            : { deadline: null };
          const stamped = notificationsForModelMutation(
            "sessionPlanningResponse",
            updateMethod,
            [{ where: { id: "r1" }, data: stampData }],
          );
          expect(stamped.filter((e) => e.channel === "shbs_workers")).toEqual([]);

          // SessionPlanningResponse state transitions always wake session_planning.
          const decided = notificationsForModelMutation(
            "sessionPlanningResponse",
            updateMethod,
            [{ where: { id: "r1" }, data: { state: decisionState } }],
          );
          expect(decided).toContainEqual({
            channel: "shbs_workers",
            payload: "session_planning",
          });
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("effectiveOfferCutoffAt and isPendingOfferHoldLive enforce cutoff clamping, CANCEL exclusion, expiry, and refresh boundaries (#1009)", () => {
    const baseMs = Date.parse("2026-11-01T00:00:00Z");
    const offsetDateArb = fc
      .integer({ min: -72 * 60, max: 72 * 60 })
      .map((minutes) => new Date(baseMs + minutes * 60_000));

    fc.assert(
      fc.property(
        fc.constantFrom("RESCHEDULE", "EXTRA", "CANCEL"),
        offsetDateArb,
        offsetDateArb,
        offsetDateArb,
        fc.boolean(),
        fc.boolean(),
        fc.option(offsetDateArb, { nil: undefined }),
        (
          requestKind,
          offerCutoffAt,
          offerStartsAt,
          sourceStartsAt,
          hasSource,
          sourceRefreshSuppressedFlag,
          refreshExecuteAt,
        ) => {
          const now = new Date(baseMs);
          const effective = effectiveOfferCutoffAt(
            offerCutoffAt,
            offerStartsAt,
            sourceStartsAt,
          );
          expect(effective.getTime()).toBeLessThanOrEqual(offerCutoffAt.getTime());
          expect(effective.getTime()).toBeLessThanOrEqual(offerStartsAt.getTime());
          expect(effective.getTime()).toBeLessThanOrEqual(sourceStartsAt.getTime());
          expect(effective.getTime()).toBe(
            Math.min(
              offerCutoffAt.getTime(),
              offerStartsAt.getTime(),
              sourceStartsAt.getTime(),
            ),
          );

          const offer = {
            cutoffAt: offerCutoffAt,
            startsAt: offerStartsAt,
            endsAt: new Date(offerStartsAt.getTime() + 45 * 60_000),
          };
          const source = hasSource
            ? {
                startsAt: sourceStartsAt,
                endsAt: new Date(sourceStartsAt.getTime() + 45 * 60_000),
                refreshSuppressed: sourceRefreshSuppressedFlag,
                plan: { termId: "term-1" },
              }
            : undefined;
          const schedules = new Map(
            refreshExecuteAt
              ? [
                  [
                    "term-1",
                    {
                      sourceTermId: "term-1",
                      state: "SCHEDULED",
                      executeAt: refreshExecuteAt,
                      version: 1,
                      updatedAt: new Date(baseMs - 3_600_000),
                    },
                  ],
                ]
              : [],
          );

          const live = isPendingOfferHoldLive({
            requestKind,
            offer,
            source,
            termId: "term-1",
            schedules,
            now,
          });

          const sourceExpired = hasSource && sourceStartsAt <= now;
          const offerExpired = offerCutoffAt <= now || offerStartsAt <= now;
          const sourceRefreshBlocked =
            hasSource &&
            (sourceRefreshSuppressedFlag ||
              (refreshExecuteAt !== undefined &&
                source!.endsAt > refreshExecuteAt &&
                (sourceStartsAt > now ||
                  new Date(baseMs - 3_600_000) < sourceStartsAt)));
          const offerRefreshBlocked =
            refreshExecuteAt !== undefined && offer.endsAt > refreshExecuteAt;

          const expectedLive =
            requestKind !== "CANCEL" &&
            !offerExpired &&
            !sourceExpired &&
            !sourceRefreshBlocked &&
            !offerRefreshBlocked;

          expect(live).toBe(expectedLive);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("tutee self-excuse cutoff classification, attendance-choice guards, and consecutive streak counting preserve invariants", () => {
    const statusArb = fc.constantFrom<TuteeExcuseStatus | null>(
      null,
      "EXCUSED",
      "PENDING_TUTOR",
      "APPROVED",
      "REJECTED",
      "CANCELLED",
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
        fc.integer({
          min: PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffDays.min,
          max: PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffDays.max,
        }),
        fc.boolean(),
        fc.integer({
          min: PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffMinutes.min,
          max: PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffMinutes.max,
        }),
        fc.integer({ min: -10 * 86_400_000, max: 10 * 86_400_000 }),
        fc.constantFrom(
          "Asia/Shanghai",
          "UTC",
          "Asia/Kolkata",
          "America/New_York",
        ),
        statusArb,
        (
          startsAtMs,
          cutoffDays,
          cutoffTimeEnabled,
          cutoffMinutes,
          deltaMs,
          timeZone,
          excuseStatus,
        ) => {
          const startsAt = new Date(startsAtMs);
          const sessionDate = programDateKey(startsAt, timeZone);
          const cutoffDate = tuteeExcuseCutoffDateKey(sessionDate, cutoffDays);
          const now = new Date(startsAtMs + deltaMs);
          const policy = {
            cutoffDays,
            cutoffTimeEnabled,
            cutoffMinutes,
            timeZone,
            sessionDate,
          };

          const onTime = canSelfExcuseBeforeCutoff(startsAt, now, policy);
          const classified = classifyTuteeExcuseSubmission(
            startsAt,
            now,
            policy,
          );
          const resolved = resolveTuteeExcuseCutoff(startsAt, policy);
          if (cutoffDays === 0) {
            expect(resolved.inclusive).toBe(false);
            expect(resolved.cutoffAt.getTime()).toBe(startsAt.getTime());
            expect(onTime).toBe(now.getTime() < startsAt.getTime());
          } else {
            expect(resolved.inclusive).toBe(cutoffTimeEnabled);
            expect(onTime).toBe(
              resolved.inclusive
                ? now.getTime() <= resolved.cutoffAt.getTime()
                : now.getTime() < resolved.cutoffAt.getTime(),
            );
            // Cutoff instant matches the local cutoff date/time (or next-day 00:00) outside DST gaps.
            if (!cutoffTimeEnabled) {
              const wallBefore = programWallClock(
                new Date(resolved.cutoffAt.getTime() - 1),
                timeZone,
              );
              expect(wallBefore.dateKey <= cutoffDate || wallBefore.dateKey === addPlanningDays(cutoffDate, 1)).toBe(true);
            }
          }
          expect(classified).toEqual(
            onTime
              ? { status: "EXCUSED", isLate: false }
              : { status: "PENDING_TUTOR", isLate: true },
          );

          // Attendance-choice guard: tutors cannot manually enter EXCUSED_ABSENT
          // unless the tutee submitted an effective or pending self-excuse.
          const allowed = allowedTutorAttendanceStatuses(excuseStatus);
          const defaultChoice = defaultTutorAttendanceStatus(excuseStatus);
          expect(allowed).toContain("PRESENT");
          expect(allowed).toContain(defaultChoice);
          if (isEffectiveTuteeExcuse(excuseStatus)) {
            expect(allowed).toEqual(["EXCUSED_ABSENT", "PRESENT"]);
            expect(defaultChoice).toBe("EXCUSED_ABSENT");
          } else if (excuseStatus === "PENDING_TUTOR") {
            expect(allowed).toEqual(["EXCUSED_ABSENT", "UNEXCUSED_ABSENT", "PRESENT"]);
          } else {
            expect(allowed).toEqual(["PRESENT", "UNEXCUSED_ABSENT"]);
            expect(allowed).not.toContain("EXCUSED_ABSENT");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // All-tutees-excused requires non-empty roster and universal effective excuse.
    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(2, 8), { minLength: 0, maxLength: 6 }),
        fc.array(statusArb, { minLength: 6, maxLength: 6 }),
        (tuteeIds, statuses) => {
          const map = new Map<string, TuteeExcuseStatus>();
          tuteeIds.forEach((id, idx) => {
            const st = statuses[idx];
            if (st) map.set(id, st);
          });
          const allExcused = areAllCohortTuteesExcused(tuteeIds, map);
          const expected =
            tuteeIds.length > 0 &&
            tuteeIds.every((id) => isEffectiveTuteeExcuse(map.get(id)));
          expect(allExcused).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Effective excused absence counting is permutation-invariant, deduplicates repeated keys,
    // and lets OVERRIDDEN (PRESENT / UNEXCUSED_ABSENT / TUTOR_ABSENT) strictly dominate EXCUSED.
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            key: fc.constantFrom("cohort:1", "cohort:2", "cohort:3", "cohort:4", "block:a"),
            kind: fc.constantFrom<"EXCUSED" | "OVERRIDDEN">("EXCUSED", "OVERRIDDEN"),
          }),
          { minLength: 0, maxLength: 16 },
        ),
        (items) => {
          const records: TuteeExcuseCountRecord[] = items;
          const forward = countEffectiveExcusedAbsenceKeys(records);
          const reversed = countEffectiveExcusedAbsenceKeys([...records].reverse());
          expect([...forward].sort()).toEqual([...reversed].sort());
          for (const item of records) {
            if (item.kind === "OVERRIDDEN") {
              expect(forward.has(item.key)).toBe(false);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Auto red card awards strictly on multiples of threshold and never when disabled or already effective.
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 50 }),
        fc.integer({ min: 0, max: 20 }),
        fc.boolean(),
        fc.boolean(),
        (prev, threshold, disciplineEnabled, alreadyEffective) => {
          const plan = planExcuseAutoRedCard({
            previousExcusedCount: prev,
            threshold,
            disciplineEnabled,
            alreadyEffective,
          });
          if (!disciplineEnabled || threshold <= 0 || alreadyEffective) {
            expect(plan.shouldAwardRedCard).toBe(false);
          } else {
            expect(plan.shouldAwardRedCard).toBe(
              Math.floor((prev + 1) / threshold) > Math.floor(prev / threshold),
            );
            expect(plan.excusesUntilNextRedCard).toBe(
              threshold - (prev % threshold),
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Revocation caps remaining valid cards at floor(rem / threshold), invalidates the linked card
    // when stepping back across a milestone, and prevents the 3+4-cancel-3 bypass exploit.
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 20 }),
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 0, max: 6 }),
        (remaining, threshold, cardCount) => {
          const cards = Array.from({ length: cardCount }, (_, idx) => ({
            id: `card-${idx}`,
            excuseId: `ex-${idx}`,
            createdAt: new Date(Date.UTC(2026, 9, idx + 1)),
          }));
          const revoked = selectAutoExcuseCardsToInvalidateOnRevocation({
            remainingExcusedCount: remaining,
            threshold,
            validAutoExcuseCards: cards,
            revokedExcuseId: cardCount > 0 ? "ex-0" : null,
          });
          const revokedSet = new Set(revoked);
          const uncrossed =
            Math.floor(remaining / threshold) <
            Math.floor((remaining + 1) / threshold);
          if (cardCount > 0 && uncrossed) {
            expect(revokedSet.has("card-0")).toBe(true);
          }
          if (!uncrossed && cardCount <= Math.floor(remaining / threshold)) {
            expect(revokedSet.size).toBe(0);
          }
          expect(cardCount - revokedSet.size).toBeLessThanOrEqual(
            Math.floor(remaining / threshold),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // #1374: DST monotonicity & PostgreSQL AT TIME ZONE parity across spring-forward gaps,
    // fall-back repeated hours, midnight-DST zones, and negative-DST zones.
    const dstTransitionCases = [
      { timeZone: "America/New_York", cutoffDate: "2026-11-01", anchorUtc: "2026-11-01T06:00:00.000Z" },
      { timeZone: "America/New_York", cutoffDate: "2026-03-08", anchorUtc: "2026-03-08T07:00:00.000Z" },
      { timeZone: "Europe/London", cutoffDate: "2026-10-25", anchorUtc: "2026-10-25T01:00:00.000Z" },
      { timeZone: "Europe/Dublin", cutoffDate: "2026-10-25", anchorUtc: "2026-10-25T01:00:00.000Z" },
      { timeZone: "Europe/Dublin", cutoffDate: "2026-03-29", anchorUtc: "2026-03-29T01:00:00.000Z" },
      { timeZone: "America/Havana", cutoffDate: "2026-10-31", anchorUtc: "2026-11-01T05:00:00.000Z" },
      { timeZone: "America/Santiago", cutoffDate: "2026-09-05", anchorUtc: "2026-09-06T04:00:00.000Z" },
      { timeZone: "America/Santiago", cutoffDate: "2026-04-04", anchorUtc: "2026-04-05T03:00:00.000Z" },
      { timeZone: "Pacific/Chatham", cutoffDate: "2026-09-27", anchorUtc: "2026-09-26T14:00:00.000Z" },
      { timeZone: "Pacific/Chatham", cutoffDate: "2026-04-05", anchorUtc: "2026-04-04T14:00:00.000Z" },
    ] as const;

    fc.assert(
      fc.property(
        fc.constantFrom(...dstTransitionCases),
        fc.integer({ min: 0, max: 3 }),
        fc.boolean(),
        fc.integer({ min: 0, max: 1439 }),
        fc.integer({ min: -4 * 3_600_000, max: 4 * 3_600_000 }),
        fc.integer({ min: 0, max: 4 * 3_600_000 }),
        (scenario, cutoffDays, cutoffTimeEnabled, cutoffMinutes, offset1Ms, deltaMs) => {
          const sessionDate = addPlanningDays(scenario.cutoffDate, Math.max(1, cutoffDays));
          const startsAt = new Date(Date.parse(scenario.anchorUtc) + Math.max(1, cutoffDays) * 86_400_000);
          const policy = {
            cutoffDays,
            cutoffTimeEnabled,
            cutoffMinutes,
            timeZone: scenario.timeZone,
            sessionDate,
          };
          const t1 = new Date(Date.parse(scenario.anchorUtc) + offset1Ms);
          const t2 = new Date(t1.getTime() + deltaMs);

          const before1 = canSelfExcuseBeforeCutoff(startsAt, t1, policy);
          const before2 = canSelfExcuseBeforeCutoff(startsAt, t2, policy);
          // Strict monotonicity in UTC: once past cutoff, never flips back to on-time.
          if (!before1) {
            expect(before2).toBe(false);
          }

          // Exact single-instant boundary flip around resolveTuteeExcuseCutoff.
          const { cutoffAt, inclusive } = resolveTuteeExcuseCutoff(startsAt, policy);
          expect(
            canSelfExcuseBeforeCutoff(startsAt, new Date(cutoffAt.getTime() - 1), policy),
          ).toBe(true);
          expect(canSelfExcuseBeforeCutoff(startsAt, cutoffAt, policy)).toBe(inclusive);
          expect(
            canSelfExcuseBeforeCutoff(startsAt, new Date(cutoffAt.getTime() + 1), policy),
          ).toBe(false);

          // resolveLocalWallClockToUtc produces a valid finite instant for every minute of a DST day.
          if (cutoffDays > 0 && cutoffTimeEnabled) {
            const resolved = resolveLocalWallClockToUtc(
              scenario.cutoffDate,
              cutoffMinutes,
              scenario.timeZone,
            );
            expect(Number.isFinite(resolved.getTime())).toBe(true);
            expect(resolved.getTime()).toBe(cutoffAt.getTime());
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Timing settings schema accepts defaults and rejects out-of-bounds values.
    expect(
      programTimingSettingsSchema.safeParse(DEFAULT_PROGRAM_TIMING_SETTINGS)
        .success,
    ).toBe(true);
    expect(
      programTimingSettingsSchema.safeParse({
        ...DEFAULT_PROGRAM_TIMING_SETTINGS,
        tuteeExcusedAbsencesPerRedCard: -1,
      }).success,
    ).toBe(false);
    expect(
      programTimingSettingsSchema.safeParse({
        ...DEFAULT_PROGRAM_TIMING_SETTINGS,
        tuteeExcusedAbsencesPerRedCard: 21,
      }).success,
    ).toBe(false);
    expect(
      programTimingSettingsSchema.safeParse({
        ...DEFAULT_PROGRAM_TIMING_SETTINGS,
        tuteeSessionExcuseCutoffDays: -1,
      }).success,
    ).toBe(false);
    expect(
      programTimingSettingsSchema.safeParse({
        ...DEFAULT_PROGRAM_TIMING_SETTINGS,
        tuteeSessionExcuseCutoffMinutes: 1440,
      }).success,
    ).toBe(false);
  });

  describe("expectedAssignmentRoster continuation release invariants (#1294)", () => {
    const idArb = fc.constantFrom("t1", "t2", "t3", "t4", "t5", "t6");
    const pairingArb = fc.constantFrom("p-target", "p-other");
    const releasedAt = new Date("2026-11-01T00:00:00Z");

    it("never includes a released continuation member even when present in laterContinuations, originalTuteeIds, or addition", () => {
      fc.assert(
        fc.property(
          fc.array(idArb, { maxLength: 8 }),
          fc.array(
            fc.record({
              pairingId: pairingArb,
              tuteeId: idArb,
              released: fc.boolean(),
            }),
            { maxLength: 10 },
          ),
          fc.array(
            fc.record({
              targetPairingId: fc.option(pairingArb, { nil: null }),
              tuteeId: idArb,
            }),
            { maxLength: 10 },
          ),
          fc.option(
            fc.record({ pairingId: pairingArb, tuteeId: idArb }),
            { nil: undefined },
          ),
          (originalTuteeIds, memberSpecs, laterContinuations, addition) => {
            const continuationMembers = memberSpecs.map((spec) => ({
              pairingId: spec.pairingId,
              tuteeId: spec.tuteeId,
              releasedAt: spec.released ? releasedAt : null,
            }));
            const result = expectedAssignmentRoster({
              pairingId: "p-target",
              originalTuteeIds,
              continuationMembers,
              laterContinuations,
              addition,
            });
            const releasedOnTarget = new Set(
              continuationMembers
                .filter(
                  (m) => m.pairingId === "p-target" && m.releasedAt !== null,
                )
                .map((m) => m.tuteeId),
            );
            for (const id of releasedOnTarget) {
              expect(result).not.toContain(id);
            }
            // Sorted and deduplicated
            expect(result).toEqual([...new Set(result)].sort());
          },
        ),
        { numRuns: PROP_RUNS.standard },
      );
    });

    it("releasing one continued tutee from a multi-tutee pairing removes only that tutee and preserves all unreleased peers", () => {
      fc.assert(
        fc.property(
          fc.uniqueArray(idArb, { minLength: 2, maxLength: 6 }),
          fc.nat(),
          (roster, dropIndexRaw) => {
            const dropIdx = dropIndexRaw % roster.length;
            const dropped = roster[dropIdx]!;
            const peers = roster.filter((id) => id !== dropped);
            const originalTuteeIds = peers.slice(0, Math.max(1, peers.length - 1));
            const otherLater = peers.slice(originalTuteeIds.length);
            const baseLater = [
              { targetPairingId: "p-target", tuteeId: dropped },
              ...otherLater.map((tuteeId) => ({
                targetPairingId: "p-target",
                tuteeId,
              })),
            ];

            const beforeDrop = expectedAssignmentRoster({
              pairingId: "p-target",
              originalTuteeIds,
              continuationMembers: [
                { pairingId: "p-target", tuteeId: dropped, releasedAt: null },
              ],
              laterContinuations: baseLater,
            });
            expect(beforeDrop).toEqual([...roster].sort());

            const afterDrop = expectedAssignmentRoster({
              pairingId: "p-target",
              originalTuteeIds,
              continuationMembers: [
                { pairingId: "p-target", tuteeId: dropped, releasedAt },
              ],
              // Even if a stale ASSIGNED row still lingered in laterContinuations:
              laterContinuations: baseLater,
            });
            expect(afterDrop).toEqual([...peers].sort());
          },
        ),
        { numRuns: PROP_RUNS.standard },
      );
    });
  });

  describe("assignmentRoster continuation release & asOf invariants (#1427)", () => {
    const idArb = fc.constantFrom("t1", "t2", "t3", "t4", "t5", "t6");
    const pairingArb = fc.constantFrom("p-target", "p-other");
    const tsArb = fc
      .integer({ min: 1_790_000_000_000, max: 1_795_000_000_000 })
      .map((ms) => new Date(ms));

    it("matches expectedAssignmentRoster (sorted) when asOf is omitted, deduplicates, and isolates releases per pairing", () => {
      fc.assert(
        fc.property(
          fc.array(idArb, { maxLength: 8 }),
          fc.array(
            fc.record({
              pairingId: pairingArb,
              tuteeId: idArb,
              releasedAt: fc.option(tsArb, { nil: null }),
            }),
            { maxLength: 12 },
          ),
          (originalTuteeIds, continuationMembers) => {
            const roster = assignmentRoster(
              { continuationMembers },
              { pairingId: "p-target", tuteeIds: originalTuteeIds },
            );
            const expected = expectedAssignmentRoster({
              pairingId: "p-target",
              originalTuteeIds,
              continuationMembers,
              laterContinuations: [],
            });
            expect([...roster].sort()).toEqual(expected);
            expect(roster.length).toBe(new Set(roster).size);
          },
        ),
        { numRuns: PROP_RUNS.standard },
      );
    });

    it("enforces exact releasedAt < asOf exclusion (preserving releasedAt === asOf) and anti-monotonicity as asOf advances", () => {
      fc.assert(
        fc.property(
          fc.array(idArb, { maxLength: 8 }),
          fc.array(
            fc.record({
              pairingId: pairingArb,
              tuteeId: idArb,
              releasedAt: fc.option(tsArb, { nil: null }),
            }),
            { maxLength: 12 },
          ),
          tsArb,
          tsArb,
          (originalTuteeIds, continuationMembers, a, b) => {
            const earlier = a.getTime() <= b.getTime() ? a : b;
            const later = a.getTime() <= b.getTime() ? b : a;

            const rosterEarlier = new Set(
              assignmentRoster(
                { continuationMembers },
                { pairingId: "p-target", tuteeIds: originalTuteeIds },
                earlier,
              ),
            );
            const rosterLater = new Set(
              assignmentRoster(
                { continuationMembers },
                { pairingId: "p-target", tuteeIds: originalTuteeIds },
                later,
              ),
            );

            // Anti-monotonicity: once released before `earlier`, stays excluded at `later >= earlier`.
            for (const id of rosterLater) {
              expect(rosterEarlier.has(id)).toBe(true);
            }

            // Exact boundary: releasing at `releasedAt === asOf` preserves membership;
            // `releasedAt < asOf` excludes from both original and continuation rows.
            for (const member of continuationMembers) {
              if (member.pairingId !== "p-target" || !member.releasedAt) continue;
              if (member.releasedAt.getTime() < later.getTime()) {
                expect(rosterLater.has(member.tuteeId)).toBe(false);
              }
            }

            // Explicit equality boundary check on a single released member.
            const boundary = new Date(later.getTime());
            const atExact = assignmentRoster(
              {
                continuationMembers: [
                  { pairingId: "p-target", tuteeId: "t1", releasedAt: boundary },
                ],
              },
              { pairingId: "p-target", tuteeIds: ["t1"] },
              new Date(boundary.getTime()),
            );
            const afterExact = assignmentRoster(
              {
                continuationMembers: [
                  { pairingId: "p-target", tuteeId: "t1", releasedAt: boundary },
                ],
              },
              { pairingId: "p-target", tuteeIds: ["t1"] },
              new Date(boundary.getTime() + 1),
            );
            expect(atExact).toEqual(["t1"]);
            expect(afterExact).toEqual([]);
          },
        ),
        { numRuns: PROP_RUNS.standard },
      );
    });
  });
});

// ============================================================================
// 22. PairingGroup primary re-election / dissolution & pairing deletion guards (#1306, #1307)
// ============================================================================
describe("22. PairingGroup primary re-election / dissolution & pairing deletion guards (#1306, #1307)", () => {
  it("resolvePairingGroupPrimaryAfterRemoval is permutation-invariant, dissolves <2 members, preserves live primaries, deterministically re-elects min ID, and is idempotent (#1306)", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        fc.array(safeIdArb(1, 16), { minLength: 0, maxLength: 8 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 8, maxLength: 8 }),
        (currentPrimaryId, rawRemaining, permKeys) => {
          const result = resolvePairingGroupPrimaryAfterRemoval(
            currentPrimaryId,
            rawRemaining,
          );
          const permuted = resolvePairingGroupPrimaryAfterRemoval(
            currentPrimaryId,
            permuteWithKeys(rawRemaining, permKeys),
          );
          expect(permuted).toEqual(result);

          // Duplicate member IDs never affect the decision
          const duplicated = resolvePairingGroupPrimaryAfterRemoval(
            currentPrimaryId,
            [...rawRemaining, ...rawRemaining],
          );
          expect(duplicated).toEqual(result);

          const uniqueSorted = sortedUniqueStrings(rawRemaining);
          if (uniqueSorted.length < 2) {
            expect(result).toEqual({
              action: "dissolve",
              detachPairingIds: uniqueSorted,
            });
          } else if (uniqueSorted.includes(currentPrimaryId)) {
            expect(result).toEqual({
              action: "keep",
              primaryPairingId: currentPrimaryId,
            });
          } else {
            expect(result).toEqual({
              action: "reassign",
              primaryPairingId: uniqueSorted[0]!,
            });
            if (result.action !== "reassign") {
              throw new Error("Expected reassign transition");
            }
            // Re-elected primary is live, never dangling, and idempotent on re-check
            expect(uniqueSorted).toContain(result.primaryPairingId);
            expect(
              resolvePairingGroupPrimaryAfterRemoval(
                result.primaryPairingId,
                rawRemaining,
              ),
            ).toEqual({
              action: "keep",
              primaryPairingId: result.primaryPairingId,
            });
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("pairingDeletionGuardBlocker is sound, enforces published-plan precedence over active requests, and is monotonic under count increases (#1307)", () => {
    const countArb = fc.integer({ min: 0, max: 5 });
    const countsArb: fc.Arbitrary<PairingDeletionGuardCounts> = fc.record({
      sessionPlanAssignments: countArb,
      sessionPlanContinuationMembers: countArb,
      sessionPlanExecutions: fc.option(countArb, { nil: undefined }),
      activeRequestAssignments: countArb,
    });

    fc.assert(
      fc.property(
        countsArb,
        fc.record({
          sessionPlanAssignments: countArb,
          sessionPlanContinuationMembers: countArb,
          sessionPlanExecutions: countArb,
          activeRequestAssignments: countArb,
        }),
        (counts, deltas) => {
          const blocker = pairingDeletionGuardBlocker(counts);
          const hasPublished =
            counts.sessionPlanAssignments > 0 ||
            counts.sessionPlanContinuationMembers > 0 ||
            (counts.sessionPlanExecutions ?? 0) > 0;
          const hasActiveRequest = counts.activeRequestAssignments > 0;

          if (hasPublished) {
            expect(blocker).toBe("publishedSessionPlan");
          } else if (hasActiveRequest) {
            expect(blocker).toBe("activeStudentRequestAssignment");
          } else {
            expect(blocker).toBeNull();
          }

          // Monotonicity: adding more references never unblocks deletion
          const increased = pairingDeletionGuardBlocker({
            sessionPlanAssignments:
              counts.sessionPlanAssignments + deltas.sessionPlanAssignments,
            sessionPlanContinuationMembers:
              counts.sessionPlanContinuationMembers +
              deltas.sessionPlanContinuationMembers,
            sessionPlanExecutions:
              (counts.sessionPlanExecutions ?? 0) + deltas.sessionPlanExecutions,
            activeRequestAssignments:
              counts.activeRequestAssignments + deltas.activeRequestAssignments,
          });
          if (blocker !== null) {
            expect(increased).not.toBeNull();
          }
          if (blocker === "publishedSessionPlan") {
            expect(increased).toBe("publishedSessionPlan");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isLiveRequestExecutionAssignment matches exact headUnassign reachability (active term, live PairingTutee, OPEN survey, matching source/term, confirmed or unexpired) (#1307)", () => {
    const surveyStateArb = fc.constantFrom(
      "OPEN",
      "ABORTED",
      "WITHDRAWN",
      "EXPIRED",
      "COMPLETED",
    );
    const termIdArb = fc.constantFrom("term-a", "term-b");
    const tuteeIdArb = fc.constantFrom("tutee-1", "tutee-2");
    const now = new Date("2026-06-15T12:00:00Z");
    const dateOffsetArb = fc.constantFrom(
      new Date("2026-06-15T11:59:59Z"),
      new Date("2026-06-15T12:00:00Z"),
      new Date("2026-06-15T12:00:01Z"),
    );

    const candidateArb: fc.Arbitrary<PairingRequestExecutionCandidate> =
      fc.record({
        surveyId: safeIdArb(1, 12),
        tuteeId: tuteeIdArb,
        sourceTuteeId: tuteeIdArb,
        hasPairingTutee: fc.boolean(),
        pairingTermId: termIdArb,
        pairingTermActive: fc.boolean(),
        survey: fc.option(
          fc.record({
            state: surveyStateArb,
            tuteeId: fc.option(tuteeIdArb, { nil: null }),
            intakeTermId: termIdArb,
            confirmedAt: fc.option(dateOffsetArb, { nil: null }),
            verificationDueAt: fc.option(dateOffsetArb, { nil: null }),
          }),
          { nil: null },
        ),
      });

    fc.assert(
      fc.property(candidateArb, (candidate) => {
        const live = isLiveRequestExecutionAssignment(candidate, now);
        const s = candidate.survey;
        const expected =
          candidate.pairingTermActive &&
          candidate.hasPairingTutee &&
          s !== null &&
          s.state === "OPEN" &&
          s.tuteeId !== null &&
          s.tuteeId === candidate.sourceTuteeId &&
          s.intakeTermId === candidate.pairingTermId &&
          (s.confirmedAt !== null ||
            s.verificationDueAt === null ||
            s.verificationDueAt.getTime() > now.getTime());

        expect(live).toBe(expected);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 23. ICS SEQUENCE monotonicity, RFC 5545 bounds & tutee-excuse calendar invariants (#1370)
// ============================================================================
describe("23. ICS SEQUENCE monotonicity, RFC 5545 bounds & tutee-excuse calendar invariants (#1370)", () => {
  const excuseStatusArb: fc.Arbitrary<TuteeExcuseStatus> = fc.constantFrom(
    "EXCUSED",
    "APPROVED",
    "PENDING_TUTOR",
    "REJECTED",
    "CANCELLED",
  );

  it("maintains strictly increasing RFC 5545 SEQUENCE across arbitrary cohort revisions, refresh bumps, in-place excuse transitions, and participant cohort splits (#1370)", () => {
    type TransitionOp =
      | { kind: "cohortReschedule" }
      | { kind: "refreshBump" }
      | {
          kind: "excuseTransition";
          tuteeIdx: number;
          useExecId: boolean;
          status: TuteeExcuseStatus;
          bumpCohortVersion: boolean;
        }
      | { kind: "splitParticipant"; tuteeIdx: number };

    const opArb: fc.Arbitrary<TransitionOp> = fc.oneof(
      fc.constant({ kind: "cohortReschedule" as const }),
      fc.constant({ kind: "refreshBump" as const }),
      fc.record({
        kind: fc.constant("excuseTransition" as const),
        tuteeIdx: fc.integer({ min: 0, max: 3 }),
        useExecId: fc.boolean(),
        status: excuseStatusArb,
        bumpCohortVersion: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("splitParticipant" as const),
        tuteeIdx: fc.integer({ min: 0, max: 3 }),
      }),
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
        fc.array(opArb, { minLength: 1, maxLength: 24 }),
        (participantCount, hasTransferFlags, ops) => {
          const baseStart = new Date("2026-11-02T04:00:00Z");
          let cohortVersion = 1;
          let refreshVersion = 0;
          let currentTime = new Date("2026-10-29T04:00:00Z");

          type SimParticipant = {
            id: string;
            origTuteeId: string;
            execTuteeId: string | null;
            cohortId: string;
            version: number;
          };
          type SimExcuse = {
            cohortId: string;
            tuteeId: string;
            status: TuteeExcuseStatus;
            version: number;
            updatedAt: Date;
          };

          const participants: SimParticipant[] = Array.from(
            { length: participantCount },
            (_, idx) => ({
              id: `p-${idx}`,
              origTuteeId: `orig-${idx}`,
              execTuteeId: hasTransferFlags[idx] ? `exec-${idx}` : null,
              cohortId: "cohort-0",
              version: 1,
            }),
          );
          let nextCohortSeq = 1;
          const excuses: SimExcuse[] = [];

          const participantTuteeIds = (p: SimParticipant) =>
            p.execTuteeId ? [p.origTuteeId, p.execTuteeId] : [p.origTuteeId];

          const snapshot = () => {
            const cohort0Excuses = excuses.filter(
              (e) => e.cohortId === "cohort-0",
            );
            const scheduledOn0 = participants
              .filter((p) => p.cohortId === "cohort-0")
              .map((p) => ({ tuteeIds: participantTuteeIds(p) }));
            const tutorRev = computeSessionCalendarRevision({
              baseVersion: cohortVersion,
              refreshVersion,
              excuseVersions: cohort0Excuses.map((e) => e.version),
            });
            const tutorCancelled = areAllScheduledCohortParticipantsExcused(
              scheduledOn0,
              cohort0Excuses,
            );
            const participantStates = participants.map((p) => {
              const idSet = new Set(participantTuteeIds(p));
              const currentCohortExcuses = excuses.filter(
                (e) => e.cohortId === p.cohortId,
              );
              const planExcuses = excuses.filter((e) => idSet.has(e.tuteeId));
              return {
                uid: `commitment-${p.id}@shbs-session`,
                revision: computeSessionCalendarRevision({
                  baseVersion: p.version,
                  refreshVersion,
                  excuseVersions: planExcuses.map((e) => e.version),
                }),
                cancelled: isParticipantEffectivelyExcused(
                  participantTuteeIds(p),
                  currentCohortExcuses,
                ),
              };
            });
            return { tutorRev, tutorCancelled, participantStates };
          };

          let prev = snapshot();
          let stepIndex = 0;

          for (const op of ops) {
            stepIndex++;
            currentTime = new Date(currentTime.getTime() + 60_000);
            let tutorTouched = false;
            const touchedParticipants = new Set<number>();

            if (op.kind === "cohortReschedule") {
              cohortVersion++;
              tutorTouched = true;
              for (const [idx, p] of participants.entries()) {
                if (p.cohortId === "cohort-0") {
                  p.version++;
                  touchedParticipants.add(idx);
                }
              }
            } else if (op.kind === "refreshBump") {
              refreshVersion++;
              tutorTouched = true;
              for (let idx = 0; idx < participants.length; idx++) {
                touchedParticipants.add(idx);
              }
            } else if (op.kind === "excuseTransition") {
              const idx = op.tuteeIdx % participants.length;
              const p = participants[idx]!;
              const targetTuteeId =
                op.useExecId && p.execTuteeId ? p.execTuteeId : p.origTuteeId;
              const existing = excuses.find(
                (e) =>
                  e.cohortId === p.cohortId && e.tuteeId === targetTuteeId,
              );
              if (existing) {
                existing.status = op.status;
                existing.version++;
                existing.updatedAt = currentTime;
              } else {
                excuses.push({
                  cohortId: p.cohortId,
                  tuteeId: targetTuteeId,
                  status: op.status,
                  version: 1,
                  updatedAt: currentTime,
                });
              }
              if (p.cohortId === "cohort-0") {
                if (op.bumpCohortVersion) cohortVersion++;
                tutorTouched = true;
              }
              touchedParticipants.add(idx);
            } else {
              const idx = op.tuteeIdx % participants.length;
              const p = participants[idx]!;
              p.cohortId = `cohort-${nextCohortSeq++}`;
              p.version++;
              touchedParticipants.add(idx);
            }

            const next = snapshot();

            // 1. Tutor cohort SEQUENCE bounds & monotonicity
            expect(next.tutorRev).toBeGreaterThanOrEqual(0);
            expect(next.tutorRev).toBeLessThanOrEqual(MAX_ICS_SEQUENCE);
            if (tutorTouched && prev.tutorRev < MAX_ICS_SEQUENCE) {
              expect(next.tutorRev).toBeGreaterThan(prev.tutorRev);
            } else {
              expect(next.tutorRev).toBeGreaterThanOrEqual(prev.tutorRev);
            }

            // 2. Every participant SEQUENCE bounds & strict monotonicity when touched
            for (let idx = 0; idx < participants.length; idx++) {
              const prevP = prev.participantStates[idx]!;
              const nextP = next.participantStates[idx]!;
              expect(nextP.revision).toBeGreaterThanOrEqual(0);
              expect(nextP.revision).toBeLessThanOrEqual(MAX_ICS_SEQUENCE);
              if (
                touchedParticipants.has(idx) &&
                prevP.revision < MAX_ICS_SEQUENCE
              ) {
                expect(nextP.revision).toBeGreaterThan(prevP.revision);
              } else {
                expect(nextP.revision).toBeGreaterThanOrEqual(prevP.revision);
              }
            }

            // 3. Render full ICS and verify SEQUENCE, STATUS, and 75-octet RFC 5545 folding
            const events: SessionCalendarEvent[] = [
              {
                uid: "cohort-cohort-0@shbs-session",
                revision: next.tutorRev,
                startsAt: new Date(
                  baseStart.getTime() + stepIndex * 3_600_000,
                ),
                endsAt: new Date(
                  baseStart.getTime() + stepIndex * 3_600_000 + 45 * 60_000,
                ),
                updatedAt: currentTime,
                cancelled: next.tutorCancelled,
              },
              ...next.participantStates.map((ps) => ({
                uid: ps.uid,
                revision: ps.revision,
                startsAt: new Date(
                  baseStart.getTime() + stepIndex * 3_600_000,
                ),
                endsAt: new Date(
                  baseStart.getTime() + stepIndex * 3_600_000 + 45 * 60_000,
                ),
                updatedAt: currentTime,
                cancelled: ps.cancelled,
              })),
            ];
            const ics = renderSessionCalendar(events);
            for (const line of ics.slice(0, -2).split("\r\n")) {
              expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
            }
            expect(ics).toContain(
              `UID:cohort-cohort-0@shbs-session\r\nSEQUENCE:${next.tutorRev}\r\n`,
            );

            prev = next;
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("computeSessionCalendarRevision is permutation-invariant, monotonic, and saturates safely at MAX_ICS_SEQUENCE while areAllScheduledCohortParticipantsExcused is permutation-invariant (#1370)", () => {
    const versionArb = fc.oneof(
      fc.integer({ min: 0, max: 100 }),
      fc.integer({ min: MAX_ICS_SEQUENCE - 50, max: MAX_ICS_SEQUENCE + 50 }),
    );
    const participantSpecArb = fc.record({
      orig: shortTuteeIdArb,
      exec: fc.option(fc.constantFrom("e1", "e2", "e3", "e4", "e5"), {
        nil: null,
      }),
    });
    const excuseRowArb = fc.record({
      tuteeId: fc.constantFrom("t1", "t2", "t3", "t4", "t5", "e1", "e2", "e3", "e4", "e5"),
      status: excuseStatusArb,
    });

    fc.assert(
      fc.property(
        versionArb,
        versionArb,
        fc.array(versionArb, { maxLength: 8 }),
        fc.integer({ min: 0, max: 50 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 16,
          maxLength: 16,
        }),
        fc.array(participantSpecArb, { maxLength: 6 }),
        fc.array(excuseRowArb, { maxLength: 10 }),
        (
          baseVersion,
          refreshVersion,
          excuseVersions,
          delta,
          permKeys,
          participantSpecs,
          cohortExcuses,
        ) => {
          const rev = computeSessionCalendarRevision({
            baseVersion,
            refreshVersion,
            excuseVersions,
          });
          const revPerm = computeSessionCalendarRevision({
            baseVersion,
            refreshVersion,
            excuseVersions: permuteWithKeys(excuseVersions, permKeys),
          });
          expect(revPerm).toBe(rev);
          expect(rev).toBeGreaterThanOrEqual(0);
          expect(rev).toBeLessThanOrEqual(MAX_ICS_SEQUENCE);

          // Monotonicity under increasing base, refresh, or adding an excuse version
          expect(
            computeSessionCalendarRevision({
              baseVersion: baseVersion + delta,
              refreshVersion,
              excuseVersions,
            }),
          ).toBeGreaterThanOrEqual(rev);
          expect(
            computeSessionCalendarRevision({
              baseVersion,
              refreshVersion: refreshVersion + delta,
              excuseVersions,
            }),
          ).toBeGreaterThanOrEqual(rev);
          expect(
            computeSessionCalendarRevision({
              baseVersion,
              refreshVersion,
              excuseVersions: [...excuseVersions, delta],
            }),
          ).toBeGreaterThanOrEqual(rev);

          // Permutation invariance & non-effective status soundness for excuse coverage
          const scheduled = participantSpecs.map((spec) => ({
            tuteeIds: spec.exec ? [spec.orig, spec.exec] : [spec.orig],
          }));
          const allExcused = areAllScheduledCohortParticipantsExcused(
            scheduled,
            cohortExcuses,
          );
          const allExcusedPerm = areAllScheduledCohortParticipantsExcused(
            permuteWithKeys(scheduled, permKeys),
            permuteWithKeys(cohortExcuses, permKeys),
          );
          expect(allExcusedPerm).toBe(allExcused);
          if (scheduled.length === 0) {
            expect(allExcused).toBe(false);
          }
          const onlyNonEffective = cohortExcuses.filter(
            (e) => !isEffectiveTuteeExcuse(e.status),
          );
          expect(
            areAllScheduledCohortParticipantsExcused(
              scheduled,
              onlyNonEffective,
            ),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("recorded PRESENT attendance on held sessions overrides effective excuses for single/multi-tutee cohorts while TUTOR_ABSENT never un-cancels (#1456)", () => {
    const tuteeIdArb = fc.constantFrom(
      "t1",
      "t2",
      "t3",
      "t4",
      "e1",
      "e2",
      "e3",
      "e4",
    );
    const tutorStatusArb = fc.constantFrom(
      "PRESENT",
      "RESCHEDULED",
      "EXTRA",
      "TUTOR_ABSENT",
      null,
      undefined,
    );
    const attendanceStatusArb = fc.constantFrom(
      "PRESENT",
      "EXCUSED_ABSENT",
      "UNEXCUSED_ABSENT",
    );
    const sessionSnapArb: fc.Arbitrary<CalendarRecordedSessionSnapshot> =
      fc.record({
        id: safeIdArb(2, 10),
        tutorStatus: tutorStatusArb,
        tutees: fc.array(
          fc.record({
            tuteeId: tuteeIdArb,
            status: attendanceStatusArb,
          }),
          { maxLength: 6 },
        ),
      });
    const participantSpecArb = fc.record({
      orig: fc.constantFrom("t1", "t2", "t3", "t4"),
      exec: fc.option(fc.constantFrom("e1", "e2", "e3", "e4"), { nil: null }),
    });
    const excuseRowArb = fc.record({
      tuteeId: tuteeIdArb,
      status: excuseStatusArb,
    });

    fc.assert(
      fc.property(
        fc.array(participantSpecArb, { maxLength: 5 }),
        fc.array(excuseRowArb, { maxLength: 8 }),
        fc.array(sessionSnapArb, { maxLength: 5 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 16,
          maxLength: 16,
        }),
        (participantSpecs, cohortExcuses, sessions, permKeys) => {
          const presentIds = recordedPresentTuteeIds(sessions);
          const presentIdsPerm = recordedPresentTuteeIds(
            permuteWithKeys(sessions, permKeys),
          );
          expect(presentIdsPerm).toEqual(presentIds);

          // Held sessions contribute PRESENT tutee IDs; TUTOR_ABSENT never does.
          const expectedPresent = new Set<string>();
          for (const session of sessions) {
            if (session.tutorStatus === "TUTOR_ABSENT") continue;
            for (const row of session.tutees ?? []) {
              if (row.status === "PRESENT") {
                expectedPresent.add(row.tuteeId);
              }
            }
          }
          expect(presentIds).toEqual(expectedPresent);

          const scheduled = participantSpecs.map((spec) => ({
            tuteeIds: spec.exec ? [spec.orig, spec.exec] : [spec.orig],
          }));

          for (const participant of scheduled) {
            const attended = participant.tuteeIds.some((id) =>
              presentIds.has(id),
            );
            const excusedWithoutPresent =
              isParticipantExcusedWithoutPresentAttendance(
                participant.tuteeIds,
                cohortExcuses,
                presentIds,
              );
            if (attended) {
              expect(excusedWithoutPresent).toBe(false);
            } else {
              expect(excusedWithoutPresent).toBe(
                isParticipantEffectivelyExcused(
                  participant.tuteeIds,
                  cohortExcuses,
                ),
              );
            }
          }

          const allExcused =
            areAllScheduledParticipantsExcusedWithoutPresentAttendance(
              scheduled,
              cohortExcuses,
              presentIds,
            );
          const allExcusedPerm =
            areAllScheduledParticipantsExcusedWithoutPresentAttendance(
              permuteWithKeys(scheduled, permKeys),
              permuteWithKeys(cohortExcuses, permKeys),
              presentIds,
            );
          expect(allExcusedPerm).toBe(allExcused);

          if (scheduled.length === 0) {
            expect(allExcused).toBe(false);
          } else {
            const anyScheduledPresent = scheduled.some((p) =>
              p.tuteeIds.some((id) => presentIds.has(id)),
            );
            if (anyScheduledPresent) {
              expect(allExcused).toBe(false);
            }
            const expectedAllExcused = scheduled.every(
              (p) =>
                !p.tuteeIds.some((id) => presentIds.has(id)) &&
                isParticipantEffectivelyExcused(p.tuteeIds, cohortExcuses),
            );
            expect(allExcused).toBe(expectedAllExcused);
          }

          // Unscheduled peer PRESENT rows never alter scheduled cohort outcome.
          const withPeerPresent = new Set(presentIds);
          withPeerPresent.add("unscheduled-peer");
          expect(
            areAllScheduledParticipantsExcusedWithoutPresentAttendance(
              scheduled,
              cohortExcuses,
              withPeerPresent,
            ),
          ).toBe(allExcused);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("computeRecordedAttendanceRevision and expandConsolidatedTuteeIds preserve peer isolation, merge-block deduplication, cycle-safe multi-hop closure, and strict clock-independent RFC 5545 SEQUENCE monotonicity (#1456)", () => {
    const correctionStepArb = fc.record({
      clockDeltaSec: fc.integer({ min: -300, max: 3600 }),
      tuteeAStatus: fc.constantFrom("PRESENT", "EXCUSED_ABSENT", "UNEXCUSED_ABSENT"),
      tuteeBStatus: fc.constantFrom("PRESENT", "EXCUSED_ABSENT", "UNEXCUSED_ABSENT"),
      tutorStatus: fc.constantFrom("PRESENT", "RESCHEDULED", "TUTOR_ABSENT"),
    });

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 0, max: 5 }),
        fc.constantFrom<TuteeExcuseStatus>("EXCUSED", "APPROVED"),
        fc.boolean(),
        fc.array(correctionStepArb, { minLength: 1, maxLength: 6 }),
        (baseVersion, refreshVersion, excuseStatus, useExecId, steps) => {
          const tuteeAIds = useExecId ? ["orig-a", "exec-a"] : ["orig-a"];
          const tuteeBIds = ["orig-b"];
          const scheduled = [{ tuteeIds: tuteeAIds }, { tuteeIds: tuteeBIds }];
          const cohortExcuses = [
            { tuteeId: useExecId ? "exec-a" : "orig-a", status: excuseStatus, version: 1 },
            { tuteeId: "orig-b", status: excuseStatus, version: 1 },
          ];

          const startsAt = new Date("2026-11-10T07:00:00Z");
          const endsAt = new Date("2026-11-10T07:45:00Z");
          const createdAt = new Date("2026-11-10T08:00:00Z");

          const buildState = (
            sessions: readonly CalendarRecordedSessionSnapshot[],
            correctionCountByBlockId: ReadonlyMap<string, number>,
            at: Date,
          ) => {
            const presentIds = recordedPresentTuteeIds(sessions);
            const tutorAttendanceRev = computeRecordedAttendanceRevision(
              sessions,
              undefined,
              correctionCountByBlockId,
            );
            const tuteeAAttendanceRev = computeRecordedAttendanceRevision(
              sessions,
              tuteeAIds,
              correctionCountByBlockId,
            );
            const tuteeBAttendanceRev = computeRecordedAttendanceRevision(
              sessions,
              tuteeBIds,
              correctionCountByBlockId,
            );
            const tutorRev = computeSessionCalendarRevision({
              baseVersion,
              refreshVersion,
              excuseVersions: [
                ...cohortExcuses.map((e) => e.version),
                ...(tutorAttendanceRev > 0 ? [tutorAttendanceRev] : []),
              ],
            });
            const tuteeARev = computeSessionCalendarRevision({
              baseVersion,
              refreshVersion,
              excuseVersions: [
                cohortExcuses[0]!.version,
                ...(tuteeAAttendanceRev > 0 ? [tuteeAAttendanceRev] : []),
              ],
            });
            const tuteeBRev = computeSessionCalendarRevision({
              baseVersion,
              refreshVersion,
              excuseVersions: [
                cohortExcuses[1]!.version,
                ...(tuteeBAttendanceRev > 0 ? [tuteeBAttendanceRev] : []),
              ],
            });
            return {
              tutorRev,
              tuteeARev,
              tuteeBRev,
              tutorCancelled:
                areAllScheduledParticipantsExcusedWithoutPresentAttendance(
                  scheduled,
                  cohortExcuses,
                  presentIds,
                ),
              tuteeACancelled: isParticipantExcusedWithoutPresentAttendance(
                tuteeAIds,
                cohortExcuses,
                presentIds,
              ),
              tuteeBCancelled: isParticipantExcusedWithoutPresentAttendance(
                tuteeBIds,
                cohortExcuses,
                presentIds,
              ),
              ics: renderSessionCalendar([
                {
                  uid: "cohort-c1@shbs-session",
                  revision: tutorRev,
                  startsAt,
                  endsAt,
                  updatedAt: at,
                  cancelled:
                    areAllScheduledParticipantsExcusedWithoutPresentAttendance(
                      scheduled,
                      cohortExcuses,
                      presentIds,
                    ),
                },
                {
                  uid: "commitment-pa@shbs-session",
                  revision: tuteeARev,
                  startsAt,
                  endsAt,
                  updatedAt: at,
                  cancelled: isParticipantExcusedWithoutPresentAttendance(
                    tuteeAIds,
                    cohortExcuses,
                    presentIds,
                  ),
                },
              ]),
            };
          };

          // Phase 1: Both tutees excused, no recorded session yet -> CANCELLED
          const excusedState = buildState(
            [],
            new Map(),
            new Date("2026-11-09T12:00:00Z"),
          );
          expect(excusedState.tutorCancelled).toBe(true);
          expect(excusedState.tuteeACancelled).toBe(true);
          expect(excusedState.tuteeBCancelled).toBe(true);
          expect(computeRecordedAttendanceRevision([])).toBe(0);

          // Phase 2: Initial recording with merged primary+sibling block for Tutee A only
          const initialSessions: CalendarRecordedSessionSnapshot[] = [
            {
              id: "sess-a",
              mergeGroupId: "sess-a",
              tutorStatus: "PRESENT",
              updatedAt: new Date(createdAt.getTime() + 45),
              tutees: [
                {
                  tuteeId: useExecId ? "exec-a" : "orig-a",
                  status: "PRESENT",
                },
              ],
            },
            {
              id: "sess-a-sib",
              mergeGroupId: "sess-a",
              tutorStatus: "PRESENT",
              updatedAt: new Date(createdAt.getTime() + 50),
              tutees: [
                {
                  tuteeId: useExecId ? "exec-a" : "orig-a",
                  status: "PRESENT",
                },
              ],
            },
          ];
          const recordedState = buildState(
            initialSessions,
            new Map(),
            createdAt,
          );
          expect(recordedState.tutorCancelled).toBe(false);
          expect(recordedState.tuteeACancelled).toBe(false);
          expect(recordedState.tuteeBCancelled).toBe(true);
          expect(recordedState.tutorRev).toBe(excusedState.tutorRev + 1);
          expect(recordedState.tuteeARev).toBe(excusedState.tuteeARev + 1);
          // Peer isolation: Tutee B has no row in sess-a, so Tutee B's revision does not change
          expect(recordedState.tuteeBRev).toBe(excusedState.tuteeBRev);
          expect(recordedState.ics).toContain("STATUS:CONFIRMED\r\n");

          // Phase 3: Append-only corrections strictly increment SEQUENCE by 1 per correction
          // regardless of rapid sub-second updates or backwards clock skew, deduplicating merged blocks.
          let prev = recordedState;
          let correctionCount = 0;
          for (const step of steps) {
            correctionCount += 1;
            const updatedAt = new Date(
              createdAt.getTime() + step.clockDeltaSec * 1000,
            );
            const corrected: CalendarRecordedSessionSnapshot[] = [
              {
                id: "sess-a",
                mergeGroupId: "sess-a",
                tutorStatus: step.tutorStatus,
                updatedAt,
                tutees: [
                  {
                    tuteeId: useExecId ? "exec-a" : "orig-a",
                    status: step.tuteeAStatus,
                  },
                  { tuteeId: "orig-b", status: step.tuteeBStatus },
                ],
              },
              {
                id: "sess-a-sib",
                mergeGroupId: "sess-a",
                tutorStatus: step.tutorStatus,
                updatedAt,
                tutees: [
                  {
                    tuteeId: useExecId ? "exec-a" : "orig-a",
                    status: step.tuteeAStatus,
                  },
                  { tuteeId: "orig-b", status: step.tuteeBStatus },
                ],
              },
            ];
            const counts = new Map([["sess-a", correctionCount]]);
            const next = buildState(corrected, counts, updatedAt);
            expect(next.tutorRev).toBe(prev.tutorRev + 1);
            expect(next.tuteeARev).toBe(prev.tuteeARev + 1);
            expect(next.tuteeBRev).toBeGreaterThan(prev.tuteeBRev);
            expect(next.tutorRev).toBeLessThanOrEqual(MAX_ICS_SEQUENCE);
            expect(next.tuteeARev).toBeLessThanOrEqual(MAX_ICS_SEQUENCE);
            expect(next.tuteeBRev).toBeLessThanOrEqual(MAX_ICS_SEQUENCE);

            const held = step.tutorStatus !== "TUTOR_ABSENT";
            expect(next.tuteeACancelled).toBe(
              !(held && step.tuteeAStatus === "PRESENT"),
            );
            expect(next.tuteeBCancelled).toBe(
              !(held && step.tuteeBStatus === "PRESENT"),
            );
            expect(next.tutorCancelled).toBe(
              next.tuteeACancelled && next.tuteeBCancelled,
            );
            prev = next;
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Cycle-safe multi-hop consolidation closure invariants
    const nodeArb = fc.constantFrom("n1", "n2", "n3", "n4", "n5", "n6");
    fc.assert(
      fc.property(
        fc.array(nodeArb, { maxLength: 3 }),
        fc.array(fc.record({ sourceId: nodeArb, targetId: nodeArb }), {
          maxLength: 8,
        }),
        (seeds, edges) => {
          const expanded = new Set(expandConsolidatedTuteeIds(seeds, edges));
          for (const seed of seeds) {
            expect(expanded.has(seed)).toBe(true);
          }
          // Closure property: no edge crosses between expanded and unexpanded
          for (const edge of edges) {
            expect(expanded.has(edge.sourceId)).toBe(
              expanded.has(edge.targetId),
            );
          }
          // Idempotence
          const twice = new Set(
            expandConsolidatedTuteeIds([...expanded], edges),
          );
          expect(twice).toEqual(expanded);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("classifies early-recorded sessions out of Upcoming, into History, and deep-links every cohort to a view where it is visible", () => {
    const statusArb = fc.constantFrom("SCHEDULED", "RECORDED", "CANCELLED");
    const dayKeyArb = fc.integer({ min: 1, max: 28 }).map(
      (day) => `2026-12-${String(day).padStart(2, "0")}`,
    );

    fc.assert(
      fc.property(
        statusArb,
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: -7_200_000, max: 7_200_000 }),
        dayKeyArb,
        dayKeyArb,
        dayKeyArb,
        (status, tutoringPaused, needsAttendance, endsDeltaMs, date, w1, w2) => {
          const now = new Date("2026-12-15T12:00:00Z");
          const endsAt = new Date(now.getTime() + endsDeltaMs);
          const window = w1 <= w2 ? { start: w1, end: w2 } : { start: w2, end: w1 };
          const cohort = {
            status,
            tutoringPaused,
            needsAttendance,
            endsAt,
            date,
          };

          const inUpcoming = isCohortInUpcomingAgenda(cohort, now, window);
          const inHistory = isCohortInHistoryAgenda(cohort, now);
          const targetView = sessionDeepLinkView(cohort, now, window);

          // Recorded sessions always leave Upcoming and appear in History,
          // even when submitted early before endsAt.
          if (status === "RECORDED") {
            expect(inUpcoming).toBe(false);
            expect(inHistory).toBe(true);
            expect(targetView).toBe("history");
          }

          // Paused or cancelled sessions never belong in Upcoming; they appear
          // in History iff they have already ended.
          if (tutoringPaused || status === "CANCELLED") {
            expect(inUpcoming).toBe(false);
            if (status !== "RECORDED") {
              expect(inHistory).toBe(endsDeltaMs <= 0);
              expect(targetView).toBe(endsDeltaMs <= 0 ? "history" : "all");
            }
          }

          // Deep-link routing always lands on a view that renders the cohort.
          if (targetView === "upcoming") {
            expect(inUpcoming).toBe(true);
          } else if (targetView === "history") {
            expect(inUpcoming).toBe(false);
            expect(inHistory).toBe(true);
          } else {
            expect(inUpcoming).toBe(false);
            expect(inHistory).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isAutoPublicationWindowEligible admits only strictly-future startsAt > now and excludes in-progress windows (#1455)", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: 1, max: 180 }),
        fc.integer({ min: -10_800_000, max: 10_800_000 }),
        fc.integer({ min: 0, max: 3_600_000 }),
        (startsAt, durationMin, nowOffsetMs, laterDeltaMs) => {
          const endsAt = new Date(startsAt.getTime() + durationMin * 60_000);
          const now = new Date(startsAt.getTime() + nowOffsetMs);
          const later = new Date(now.getTime() + laterDeltaMs);
          const window = { startsAt, endsAt };

          const eligible = isAutoPublicationWindowEligible(window, now);
          expect(eligible).toBe(startsAt.getTime() > now.getTime());

          // In-progress windows (startsAt <= now < endsAt) and exact start boundary
          // are never eligible for fresh automatic publication.
          if (now.getTime() >= startsAt.getTime() && now.getTime() < endsAt.getTime()) {
            expect(eligible).toBe(false);
          }
          expect(isAutoPublicationWindowEligible(window, startsAt)).toBe(false);
          expect(
            isAutoPublicationWindowEligible(
              window,
              new Date(startsAt.getTime() - 1),
            ),
          ).toBe(true);

          // Anti-monotonicity in `now`: once ineligible, never becomes eligible later.
          if (!eligible) {
            expect(isAutoPublicationWindowEligible(window, later)).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("cohortTimetableWeekdayMatchesPlan preserves moved pre-cutover cohorts while delegating unmoved/post-cutover cases to timetableWeekdayMatchesPlan (#1454)", () => {
    fc.assert(
      fc.property(
        fc.option(weekdayArb, { nil: null }),
        isoDateKeyArb,
        isoDateKeyArb,
        fc.option(weekdayArb, { nil: null }),
        fc.boolean(),
        (effectiveWeekday, cohortDate, originalDate, scheduleDayOfWeek, preCutover) => {
          const result = cohortTimetableWeekdayMatchesPlan(
            effectiveWeekday,
            cohortDate,
            originalDate,
            scheduleDayOfWeek,
            preCutover,
          );
          if (!preCutover || cohortDate === originalDate) {
            expect(result).toBe(
              timetableWeekdayMatchesPlan(
                effectiveWeekday,
                originalDate,
                scheduleDayOfWeek,
                preCutover,
              ),
            );
          } else if (effectiveWeekday === null) {
            expect(result).toBe(false);
          } else {
            expect(result).toBe(
              effectiveWeekday === baselineCalendarWeekday(cohortDate) ||
                (scheduleDayOfWeek !== null &&
                  effectiveWeekday === scheduleDayOfWeek),
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("canDeliverSessionNoticeToAccount enforces unconditional participation and role-appropriate consent across all account states and transfer dedupe suffixes (#1457)", () => {
    const accountRoleArb = fc.constantFrom(
      "HEAD",
      "ADMIN",
      "COORDINATOR",
      "TUTOR",
      "STUDENT",
      "CREW",
      "VIEWER",
    );
    const tutorStatusArb = fc.constantFrom(
      "ACTIVE",
      "OPTED_OUT",
      "ARCHIVED",
      "PENDING",
      null,
    );
    const noticeRoleArb = fc.constantFrom<SessionNoticeRecipientRole | null>(
      "tutor",
      "tutee",
      null,
    );

    fc.assert(
      fc.property(
        accountRoleArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.option(fc.constantFrom("GRADUATED", "TRANSFERRED"), { nil: null }),
        fc.boolean(),
        tutorStatusArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        noticeRoleArb,
        (
          role,
          suspended,
          merged,
          voided,
          tutorAccessRevoked,
          departureReason,
          hasTutorId,
          tutorStatus,
          tuteeMember,
          hasTuteePolicy,
          hasTransferSuffix,
          noticeRole,
        ) => {
          const now = new Date("2026-11-01T00:00:00Z");
          const account = {
            role,
            suspendedAt: suspended ? now : null,
            mergedIntoId: merged ? "survivor-user" : null,
            recoveryVoidedAt: voided ? now : null,
            tutorAccessRevoked,
            tutorId: hasTutorId ? "tutor-1" : null,
            tutor: tutorStatus ? { status: tutorStatus } : null,
            tuteeMember,
            schoolDeparture: departureReason
              ? {
                  reason: departureReason,
                  observerRevoked: false,
                  tutorDerived: false,
                }
              : null,
          };

          const allowed = canDeliverSessionNoticeToAccount({
            account,
            role: noticeRole,
            hasTuteePolicy,
          });

          const canParticipate =
            role !== "VIEWER" &&
            !suspended &&
            !merged &&
            !voided &&
            !departureReason;
          const canActAsTutor =
            hasTutorId && tutorStatus === "ACTIVE" && !tutorAccessRevoked;
          const canActAsTutee =
            tuteeMember && (!hasTutorId || hasTuteePolicy);

          const expected =
            canParticipate &&
            (noticeRole === "tutor"
              ? canActAsTutor
              : noticeRole === "tutee"
                ? canActAsTutee
                : canActAsTutor || canActAsTutee);

          expect(allowed).toBe(expected);

          // Any suspension, departure, merge, void, or VIEWER role must fail closed.
          if (!canParticipate) {
            expect(allowed).toBe(false);
          }
          // Dual-role account without tutee-policy is always blocked for tutee notices,
          // even when tutor is inactive or tutor access is revoked.
          if (noticeRole === "tutee" && hasTutorId && !hasTuteePolicy) {
            expect(allowed).toBe(false);
          }

          // Dedupe-key role resolution handles optional :transfer:<opId> suffixes.
          if (noticeRole) {
            const dedupeKey = hasTransferSuffix
              ? `cohort:c1:1:cancelled:${noticeRole}:p1:transfer:op-1:transfer:op-2`
              : `cohort:c1:1:cancelled:${noticeRole}:p1`;
            expect(
              resolveSessionNoticeRecipientRole({ dedupeKey }),
            ).toBe(noticeRole);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolveSessionNoticeSubjectLabel and queuePublicationNotices strictly isolate per-tutee active non-released subjects without leaking sibling subjects (#1463)", async () => {
    const tuteePool = ["t1", "t2", "t3", "t4"] as const;
    const distinctSubjects = [
      "Algebra",
      "Geometry",
      "Chemistry",
      "Biology",
      "Literature",
      "Economics",
    ] as const;

    const assignmentArb: fc.Arbitrary<PublicationAssignmentSubject> = fc.record({
      pairingId: fc.constantFrom("p1", "p2", "p3", "p4", "p5"),
      subject: fc.constantFrom(...distinctSubjects),
      tuteeIds: fc.uniqueArray(fc.constantFrom(...tuteePool), {
        minLength: 1,
        maxLength: 3,
      }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(assignmentArb, {
          minLength: 1,
          maxLength: 5,
          selector: (a) => a.pairingId,
        }),
        fc.array(
          fc.record({
            pairingId: fc.constantFrom("p1", "p2", "p3", "p4", "p5"),
            tuteeId: fc.constantFrom(...tuteePool),
            released: fc.boolean(),
          }),
          { maxLength: 6 },
        ),
        fc.uniqueArray(fc.constantFrom(...tuteePool), {
          minLength: 1,
          maxLength: 4,
        }),
        async (assignments, rawContinuations, affectedTuteeIds) => {
          const seenCont = new Set<string>();
          const continuationMembers: PublicationContinuationMember[] = [];
          for (const c of rawContinuations) {
            const key = `${c.pairingId}:${c.tuteeId}`;
            if (seenCont.has(key)) continue;
            seenCont.add(key);
            continuationMembers.push({
              pairingId: c.pairingId,
              tuteeId: c.tuteeId,
              releasedAt: c.released ? new Date("2026-10-01T00:00:00Z") : null,
            });
          }

          const releasedPairs = new Set(
            continuationMembers
              .filter((m) => m.releasedAt !== null)
              .map((m) => `${m.pairingId}:${m.tuteeId}`),
          );
          const activeContByPairing = new Map<string, Set<string>>();
          for (const m of continuationMembers) {
            if (m.releasedAt !== null) continue;
            let set = activeContByPairing.get(m.pairingId);
            if (!set) {
              set = new Set<string>();
              activeContByPairing.set(m.pairingId, set);
            }
            set.add(m.tuteeId);
          }

          const expectedSubjectsFor = (targetIds: readonly string[]) => {
            const targetSet = new Set(targetIds);
            const seen = new Set<string>();
            const out: string[] = [];
            for (const a of assignments) {
              const activeOrig = a.tuteeIds.some(
                (tid) =>
                  targetSet.has(tid) &&
                  !releasedPairs.has(`${a.pairingId}:${tid}`),
              );
              const activeCont = [
                ...(activeContByPairing.get(a.pairingId) ?? []),
              ].some(
                (tid) =>
                  targetSet.has(tid) &&
                  !releasedPairs.has(`${a.pairingId}:${tid}`),
              );
              if ((activeOrig || activeCont) && !seen.has(a.subject)) {
                seen.add(a.subject);
                out.push(a.subject);
              }
            }
            return out.join(" / ").slice(0, 200);
          };

          // 1. Direct helper: tutor gets active union; each tutee gets strictly own active subjects.
          expect(
            resolveSessionNoticeSubjectLabel(
              { assignments, continuationMembers },
              "tutor:tutor-1",
              affectedTuteeIds,
            ),
          ).toBe(expectedSubjectsFor(affectedTuteeIds));

          for (const tuteeId of affectedTuteeIds) {
            const ownLabel = resolveSessionNoticeSubjectLabel(
              { assignments, continuationMembers },
              `tutee:${tuteeId}`,
              affectedTuteeIds,
            );
            const expectedOwn = expectedSubjectsFor([tuteeId]);
            expect(ownLabel).toBe(expectedOwn);

            const ownSubjectSet = new Set(
              expectedOwn ? expectedOwn.split(" / ") : [],
            );
            for (const a of assignments) {
              if (!ownSubjectSet.has(a.subject)) {
                expect(ownLabel).not.toContain(a.subject);
              }
            }
          }

          // 2. capturePublicationNotice deeply freezes assignments & continuationMembers,
          // and queuePublicationNotices emits isolated per-tutee subjectLabels.
          const mutableAssignments = assignments.map((a) => ({
            pairingId: a.pairingId,
            subject: a.subject,
            tuteeIds: [...a.tuteeIds],
          }));
          const mutableContinuations = continuationMembers.map((m) => ({
            pairingId: m.pairingId,
            tuteeId: m.tuteeId,
            releasedAt: m.releasedAt ? new Date(m.releasedAt.getTime()) : null,
          }));
          const captured = capturePublicationNotice({
            tutorId: "tutor-1",
            timeZone: "Asia/Shanghai",
            subjects: assignments.map((a) => a.subject),
            assignments: mutableAssignments,
            continuationMembers: mutableContinuations,
            cohort: {
              id: "cohort-1",
              version: 1,
              startsAt: new Date("2026-11-02T07:00:00Z"),
              endsAt: new Date("2026-11-02T07:45:00Z"),
              roomId: null,
              online: true,
            },
            tuteeIds: [...affectedTuteeIds],
            event: "schedule_updated",
          });

          // Mutate caller inputs after capture to verify deep freeze.
          mutableAssignments[0]!.tuteeIds.push("mutated-tutee");
          if (mutableContinuations[0]?.releasedAt) {
            mutableContinuations[0].releasedAt.setUTCFullYear(2099);
          }

          const inserted: Array<{
            dedupeKey: string;
            context: Record<string, unknown>;
          }> = [];
          const mockTx = {
            user: {
              findMany: async (args: {
                where?: { tutorId?: unknown; studentId?: unknown };
              }) => {
                if (args.where && "tutorId" in args.where) {
                  return [
                    {
                      id: "u-tutor",
                      email: "tutor@example.test",
                      tutorId: "tutor-1",
                    },
                  ];
                }
                return affectedTuteeIds.map((tid) => ({
                  id: `u-${tid}`,
                  email: `${tid}@example.test`,
                  studentId: tid,
                }));
              },
            },
            studentProfileOwnership: {
              findMany: async () => [],
            },
            room: {
              findMany: async () => [],
            },
            sessionNotice: {
              findMany: async () => [],
              createMany: async (args: {
                data: Array<{
                  dedupeKey: string;
                  context: Record<string, unknown>;
                }>;
              }) => {
                inserted.push(...args.data);
                return { count: args.data.length };
              },
            },
          };

          await queuePublicationNotices(mockTx as never, [captured]);

          const tutorIntent = inserted.find((row) =>
            row.dedupeKey.endsWith(":tutor:tutor-1"),
          );
          expect(tutorIntent?.context.subjectLabel).toBe(
            expectedSubjectsFor(affectedTuteeIds),
          );
          for (const tuteeId of affectedTuteeIds) {
            const tuteeIntent = inserted.find((row) =>
              row.dedupeKey.endsWith(`:tutee:${tuteeId}`),
            );
            expect(tuteeIntent?.context.subjectLabel).toBe(
              expectedSubjectsFor([tuteeId]),
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("isFormalizableSuggestion rejects any stale version, past/recorded/cancelled/suppressed cohort, missing learner, or changed owner (#1504)", () => {
    const now = new Date("2026-10-26T00:00:00.000Z");
    fc.assert(
      fc.property(
        fc.record({
          used: fc.boolean(),
          sourceVersion: fc.integer({ min: 1, max: 5 }),
          cohortVersion: fc.integer({ min: 1, max: 5 }),
          refreshSuppressed: fc.boolean(),
          startsInFuture: fc.boolean(),
          status: fc.constantFrom("SCHEDULED", "CANCELLED", "RECORDED"),
          hasSessions: fc.boolean(),
          sourceInvalidated: fc.boolean(),
          paused: fc.boolean(),
          participantScheduled: fc.boolean(),
          ownerMatches: fc.boolean(),
        }),
        (s) => {
          const cohortDate = "2026-11-02";
          const cohortId = "cohort-prop";
          const tuteeId = "tutee-prop";
          const actorUserId = "user-prop";
          const pauses = s.paused
            ? [
                {
                  date: cohortDate,
                  endDate: cohortDate,
                  schedulingEffect: "PAUSE_REGULAR",
                  active: true,
                },
              ]
            : [];
          const result = isFormalizableSuggestion(
            {
              usedAt: s.used ? new Date("2026-10-25T00:00:00.000Z") : null,
              cohortId,
              tuteeId,
              actorUserId,
              sourceVersion: s.sourceVersion,
            },
            {
              id: cohortId,
              date: cohortDate,
              startsAt: new Date(
                s.startsInFuture
                  ? "2026-11-02T07:00:00.000Z"
                  : "2026-10-25T07:00:00.000Z",
              ),
              endsAt: new Date(
                s.startsInFuture
                  ? "2026-11-02T07:45:00.000Z"
                  : "2026-10-25T07:45:00.000Z",
              ),
              status: s.status,
              version: s.cohortVersion,
              sourceInvalidated: s.sourceInvalidated,
              refreshSuppressed: s.refreshSuppressed,
              sessions: s.hasSessions ? [{ id: "sess-1" }] : [],
              plan: {
                termId: "term-1",
                participants: [
                  {
                    cohortId,
                    tuteeId,
                    status: s.participantScheduled ? "SCHEDULED" : "CANCELLED",
                    tutoringPauseSuppressed: s.paused && !s.participantScheduled,
                  },
                ],
              },
            },
            {
              now,
              tutoringPauses: pauses,
              ownerUserId: s.ownerMatches ? actorUserId : "other-user",
            },
          );

          const pausedSource = s.paused && !s.participantScheduled;
          const expected =
            !s.used &&
            s.sourceVersion === s.cohortVersion &&
            !s.refreshSuppressed &&
            s.startsInFuture &&
            s.status !== "RECORDED" &&
            !s.hasSessions &&
            (s.status === "SCHEDULED" || pausedSource) &&
            (!s.sourceInvalidated || pausedSource) &&
            (s.participantScheduled || pausedSource) &&
            s.ownerMatches;
          expect(result).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("sessionPlanningNoticeCopy never labels a rejected RESCHEDULE or EXTRA proposal as a cancelled appointment while preserving agreed CANCEL notices (#1505)", () => {
    const dayArb = fc.integer({ min: 1, max: 25 });
    fc.assert(
      fc.property(
        dayArb,
        fc.integer({ min: 1, max: 4 }),
        fc.constantFrom("en" as const, "zh" as const),
        (origDay, offsetDays, locale) => {
          const propDay = origDay + offsetDays;
          const origStart = new Date(
            Date.UTC(2026, 10, origDay, 7, 0, 0),
          ).toISOString();
          const origEnd = new Date(
            Date.UTC(2026, 10, origDay, 7, 45, 0),
          ).toISOString();
          const propStart = new Date(
            Date.UTC(2026, 10, propDay, 7, 0, 0),
          ).toISOString();
          const propEnd = new Date(
            Date.UTC(2026, 10, propDay, 7, 45, 0),
          ).toISOString();
          const cancelledLabel =
            locale === "en" ? "Cancelled session time:" : "已取消辅导时间：";
          const proposedLabel =
            locale === "en" ? "Proposed time:" : "提议时间：";
          const propDateStr = new Intl.DateTimeFormat(locale, {
            timeZone: "Asia/Shanghai",
            dateStyle: "long",
          }).format(new Date(propStart));

          // 1) RESCHEDULE (new context): cancelled = orig, proposed = prop
          const reschedNew = sessionPlanningNoticeCopy(
            "cancelled",
            {
              kind: "RESCHEDULE",
              startsAt: origStart,
              endsAt: origEnd,
              originalStartsAt: origStart,
              proposedStartsAt: propStart,
              proposedEndsAt: propEnd,
              timeZone: "Asia/Shanghai",
            },
            false,
            locale,
          );
          expect(reschedNew.text).toContain(cancelledLabel);
          expect(reschedNew.text).toContain(`${proposedLabel}${locale === "en" ? " " : ""}${propDateStr}`);
          expect(reschedNew.text).not.toContain(`${cancelledLabel}${locale === "en" ? " " : ""}${propDateStr}`);

          // 2) RESCHEDULE (legacy context): never labels propStart as Cancelled session time
          const reschedLegacy = sessionPlanningNoticeCopy(
            "cancelled",
            {
              kind: "RESCHEDULE",
              startsAt: propStart,
              endsAt: propEnd,
              originalStartsAt: origStart,
              timeZone: "Asia/Shanghai",
            },
            false,
            locale,
          );
          expect(reschedLegacy.text).not.toContain(cancelledLabel);
          expect(reschedLegacy.text).toContain(`${proposedLabel}${locale === "en" ? " " : ""}${propDateStr}`);

          // 3) EXTRA rejection: never uses cancelledLabel or Original start
          const extraRej = sessionPlanningNoticeCopy(
            "cancelled",
            {
              kind: "EXTRA",
              startsAt: propStart,
              endsAt: propEnd,
              originalStartsAt: origStart,
              timeZone: "Asia/Shanghai",
            },
            false,
            locale,
          );
          expect(extraRej.text).not.toContain(cancelledLabel);
          expect(extraRej.text).toContain(`${proposedLabel}${locale === "en" ? " " : ""}${propDateStr}`);

          // 4) Agreed CANCEL extra-session cancellation preserves cancelledLabel
          const agreedCancel = sessionPlanningNoticeCopy(
            "cancelled",
            {
              kind: "CANCEL",
              startsAt: propStart,
              endsAt: propEnd,
              timeZone: "Asia/Shanghai",
            },
            false,
            locale,
          );
          expect(agreedCancel.text).toContain(`${cancelledLabel}${locale === "en" ? " " : ""}${propDateStr}`);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// Pairing-backed extra-session default date eligibility during breaks
// ============================================================================
describe("Pairing-backed extra-session default date eligibility", () => {
  it("clamps defaultDate within term bounds and rejects ended terms or refreshes that cannot fit 45 min", () => {
    const calendarDateArb = fc
      .integer({ min: 0, max: 3650 })
      .map((days) => addPlanningDays("2020-01-01", days));
    const dayOffsetArb = fc.integer({ min: -40, max: 40 });
    const tzArb = fc.constantFrom(
      "Asia/Shanghai",
      "America/New_York",
      "Europe/London",
    );
    fc.assert(
      fc.property(
        calendarDateArb,
        fc.integer({ min: 0, max: 1439 }),
        fc.option(dayOffsetArb, { nil: null }),
        fc.option(dayOffsetArb, { nil: null }),
        fc.option(fc.integer({ min: -120, max: 20_000 }), { nil: null }),
        tzArb,
        (today, minuteOfDay, startOffset, endOffset, refreshMinOffset, timeZone) => {
          const termStartDate =
            startOffset === null ? null : addPlanningDays(today, startOffset);
          const termEndDate =
            endOffset === null ? null : addPlanningDays(today, endOffset);
          const now = new Date(
            programDayStart(today, timeZone).getTime() + minuteOfDay * 60_000,
          );
          const effectiveToday = programDateKey(now, timeZone);
          const refreshExecuteAt =
            refreshMinOffset === null
              ? null
              : new Date(now.getTime() + refreshMinOffset * 60_000);

          const result = eligibleExtraPairingDefaultDate({
            today: effectiveToday,
            termStartDate,
            termEndDate,
            refreshExecuteAt,
            now,
            timeZone,
          });

          const latestStartToday = (() => {
            try {
              return plannedWindow(
                { date: effectiveToday, startMin: 1395, online: true },
                timeZone,
              ).startsAt;
            } catch {
              return programDayStart(
                addPlanningDays(effectiveToday, 1),
                timeZone,
              );
            }
          })();
          const earliestDate =
            latestStartToday.getTime() > now.getTime()
              ? effectiveToday
              : addPlanningDays(effectiveToday, 1);

          const nextMinuteMs =
            Math.floor(now.getTime() / 60_000) * 60_000 + 60_000;
          if (result !== null) {
            expect(result >= earliestDate).toBe(true);
            if (termStartDate) expect(result >= termStartDate).toBe(true);
            if (termEndDate) expect(result <= termEndDate).toBe(true);
            if (refreshExecuteAt) {
              expect(result <= programDateKey(refreshExecuteAt, timeZone)).toBe(
                true,
              );
              const earliestStartMs = Math.max(
                programDayStart(result, timeZone).getTime(),
                nextMinuteMs,
              );
              expect(
                earliestStartMs + PLANNED_SESSION_MINUTES * 60_000,
              ).toBeLessThanOrEqual(refreshExecuteAt.getTime());
            }
          } else {
            const endedTerm =
              termEndDate !== null && earliestDate > termEndDate;
            const invertedTerm =
              termStartDate !== null &&
              termEndDate !== null &&
              termStartDate > termEndDate;
            const candidate =
              termStartDate !== null && termStartDate > earliestDate
                ? termStartDate
                : earliestDate;
            const candidateStartMs = Math.max(
              programDayStart(candidate, timeZone).getTime(),
              nextMinuteMs,
            );
            const insufficientRefresh =
              refreshExecuteAt !== null &&
              (candidate > programDateKey(refreshExecuteAt, timeZone) ||
                candidateStartMs + PLANNED_SESSION_MINUTES * 60_000 >
                  refreshExecuteAt.getTime());
            expect(endedTerm || invertedTerm || insufficientRefresh).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("termDateKey/parseTermDateKey round-trip UTC dates and extraSessionWindowStatus enforces end-date vs refresh cutoffs across time zones", () => {
    expect(isValidDateKey("2026-02-30")).toBe(false);
    expect(isValidDateKey("2024-02-29")).toBe(true);
    expect(isValidDateKey("2025-02-29")).toBe(false);

    fc.assert(
      fc.property(
        fc.constantFrom("Asia/Shanghai", "UTC", "America/New_York"),
        fc.integer({ min: 0, max: 300 }),
        fc.integer({ min: 0, max: 1439 }),
        fc.option(fc.integer({ min: -10, max: 30 }), { nil: null }),
        fc.option(fc.integer({ min: -60, max: 24 * 60 * 5 }), { nil: null }),
        (timeZone, dayOffset, minuteOfDay, endOffset, refreshMinOffset) => {
          const today = addPlanningDays("2026-01-01", dayOffset);
          // Round-trip UTC calendar date regardless of negative-offset timeZone
          expect(termDateKey(parseTermDateKey(today))).toBe(today);

          const termEndDate =
            endOffset === null ? null : addPlanningDays(today, endOffset);
          const now = new Date(
            programDayStart(today, timeZone).getTime() + minuteOfDay * 60_000,
          );
          const effectiveToday = programDateKey(now, timeZone);
          const refreshExecuteAt =
            refreshMinOffset === null
              ? null
              : new Date(now.getTime() + refreshMinOffset * 60_000);

          const status = extraSessionWindowStatus({
            today: effectiveToday,
            termStartDate: null,
            termEndDate,
            refreshExecuteAt,
            now,
            timeZone,
          });
          const expectedDate = eligibleExtraPairingDefaultDate({
            today: effectiveToday,
            termStartDate: null,
            termEndDate,
            refreshExecuteAt,
            now,
            timeZone,
          });

          expect(status.allowed).toBe(expectedDate !== null);
          expect(status.defaultDate).toBe(expectedDate);
          if (status.allowed) {
            expect(status.closedReason).toBeNull();
            if (termEndDate) {
              expect(status.defaultDate! <= termEndDate).toBe(true);
            }
          } else {
            const withoutRefresh = eligibleExtraPairingDefaultDate({
              today: effectiveToday,
              termStartDate: null,
              termEndDate,
              refreshExecuteAt: null,
              now,
              timeZone,
            });
            expect(status.closedReason).toBe(
              withoutRefresh === null ? "term_ended" : "refresh_cutoff",
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("approvalReview and approvalPresentation expose periodName and before/after endDate for program.setPeriodEndDate", () => {
    const targets = {
      term: {
        id: "term-q1",
        name: "26-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        startDate: "2026-09-01",
        endDate: "2027-01-10",
        active: true,
      },
    };
    const payload = {
      expectedTermId: "term-q1",
      expectedEndDate: "2027-01-10",
      endDate: "2027-01-24",
    };
    const review = approvalReview("program.setPeriodEndDate", payload, targets);
    expect(review.changes).toEqual([
      {
        key: "endDate",
        requested: "2027-01-24",
        before: "2027-01-10",
        hasBefore: true,
      },
    ]);
    const presented = approvalPresentation(
      "program.setPeriodEndDate",
      payload,
      targets,
    );
    expect(presented.facts).toEqual([
      { key: "periodName", value: "26-27 Q1" },
    ]);
  });

  it("compareOwnedOfferResponses deterministically prioritizes open pending over due-timeout pending over resolved, respecting explicit-only pauses and cutoffs", () => {
    const responseArb = fc.record({
      actorKey: fc
        .stringMatching(/^[a-z0-9]{1,8}$/)
        .map((id) => `tutee:${id}`),
      state: fc.constantFrom("PENDING", "ACCEPTED", "REJECTED"),
      delivered: fc.boolean(),
      deadlineDeltaMs: fc.option(fc.integer({ min: -86_400_000, max: 86_400_000 }), {
        nil: null,
      }),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(responseArb, {
          selector: (r) => r.actorKey,
          minLength: 1,
          maxLength: 8,
        }),
        fc.boolean(),
        fc.boolean(),
        (rawResponses, requiresExplicitAcceptance, cutoffReached) => {
          const now = new Date("2026-11-02T00:00:00Z");
          const rows = rawResponses.map((r) => ({
            actorKey: r.actorKey,
            state: r.state,
            deliveredAt: r.delivered ? new Date(now.getTime() - 3_600_000) : null,
            deadline:
              r.deadlineDeltaMs === null
                ? null
                : new Date(now.getTime() + r.deadlineDeltaMs),
          }));
          const opts = { now, requiresExplicitAcceptance, cutoffReached };

          const forward = [...rows].sort((a, b) =>
            compareOwnedOfferResponses(a, b, opts),
          );
          const reversed = [...rows]
            .reverse()
            .sort((a, b) => compareOwnedOfferResponses(a, b, opts));
          expect(forward.map((r) => r.actorKey)).toEqual(
            reversed.map((r) => r.actorKey),
          );

          const openPending = rows
            .filter(
              (r) =>
                r.state === "PENDING" && !isPendingResponseDueTimeout(r, opts),
            )
            .map((r) => r.actorKey)
            .sort();
          const duePending = rows
            .filter((r) => isPendingResponseDueTimeout(r, opts))
            .map((r) => r.actorKey)
            .sort();
          const resolved = rows
            .filter((r) => r.state !== "PENDING")
            .map((r) => r.actorKey)
            .sort();
          if (requiresExplicitAcceptance || cutoffReached) {
            expect(duePending).toEqual([]);
          }
          expect(forward.map((r) => r.actorKey)).toEqual([
            ...openPending,
            ...duePending,
            ...resolved,
          ]);

          // Without options, all PENDING responses sort before resolved by actorKey.
          const withoutOpts = [...rows].sort((a, b) =>
            compareOwnedOfferResponses(a, b),
          );
          expect(withoutOpts.map((r) => r.actorKey)).toEqual([
            ...rows
              .filter((r) => r.state === "PENDING")
              .map((r) => r.actorKey)
              .sort(),
            ...resolved,
          ]);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("selectOwnedSuggestionTutee binds to scheduled over paused regardless of lexical ID order and isolates pausedOnly rosters", () => {
    const idArb = fc.stringMatching(/^[a-z0-9]{1,8}$/).map((s) => `tutee-${s}`);
    fc.assert(
      fc.property(
        fc.uniqueArray(idArb, { minLength: 0, maxLength: 4 }),
        fc.uniqueArray(idArb, { minLength: 0, maxLength: 4 }),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("none", "scheduled", "paused", "external", "mixed-candidates"),
        idArb,
        (scheduledRaw, pausedRaw, policyPaused, pausedOnly, requestMode, externalId) => {
          const scheduledSet = new Set(scheduledRaw);
          const pausedOnlyIds = pausedRaw.filter((id) => !scheduledSet.has(id));
          const activePaused = policyPaused ? [...pausedOnlyIds].sort() : [];
          const scheduled = [...scheduledRaw].sort();
          const eligible = pausedOnly
            ? activePaused
            : scheduled.length > 0
              ? scheduled
              : activePaused;

          const requestedTuteeId =
            requestMode === "scheduled"
              ? (scheduled[scheduled.length - 1] ?? externalId)
              : requestMode === "paused"
                ? (pausedOnlyIds[0] ?? externalId)
                : requestMode === "external"
                  ? externalId
                  : undefined;

          if (requestMode === "mixed-candidates") {
            const candidatePool = [
              ...(pausedOnlyIds[0] ? [pausedOnlyIds[0]] : []),
              ...(scheduled[scheduled.length - 1]
                ? [scheduled[scheduled.length - 1]!]
                : []),
              externalId,
            ];
            const result = selectOwnedSuggestionTutee({
              scheduledOwnedIds: scheduledRaw,
              pausedOwnedIds: pausedOnlyIds,
              policyPaused,
              pausedOnly,
              requestedCandidateIds: candidatePool,
            });
            const expected =
              [...new Set(candidatePool)]
                .sort()
                .find((id) => eligible.includes(id)) ?? null;
            expect(result).toBe(expected);
            return;
          }

          const result = selectOwnedSuggestionTutee({
            scheduledOwnedIds: scheduledRaw,
            pausedOwnedIds: pausedOnlyIds,
            policyPaused,
            pausedOnly,
            requestedTuteeId,
          });

          if (!eligible.length) {
            expect(result).toBeNull();
          } else if (requestedTuteeId !== undefined) {
            expect(result).toBe(
              eligible.includes(requestedTuteeId) ? requestedTuteeId : null,
            );
          } else {
            expect(result).toBe(eligible[0]!);
            // When not pausedOnly and at least one scheduled learner exists, never select a paused learner.
            if (!pausedOnly && scheduled.length > 0) {
              expect(scheduled.includes(result!)).toBe(true);
              expect(pausedOnlyIds.includes(result!)).toBe(false);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});
