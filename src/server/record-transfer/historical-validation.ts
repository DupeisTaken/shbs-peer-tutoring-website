import {
  historicalYear,
  legacyAcademicRecordId,
} from "~/lib/historical-academics";
import { legacySignupDeclineSnapshotSchema } from "~/lib/legacy-signup-decline";
import { programDateKey } from "~/lib/program-time";
import { publishedPolicy } from "~/server/policy-acceptance";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import {
  crewStatusRequestTargetError,
  historicalAcademicRecordTargetError,
  isActiveParticipantUser,
  legacySignupDeclineTargetError,
  oldestLivePatrolBucketMs,
  recordTransferImportError,
  tutorStatusRequestTargetError,
} from "~/server/record-transfer-boundary";
import type { TransactionDb } from "~/server/transactions";
import { fail, type Row, type Table } from "./catalogue-and-export";

export function validateDomainRow(table: Table, row: Row) {
  if (table === "LegacySignupDecline") {
    const snapshot = legacySignupDeclineSnapshotSchema.safeParse(
      row.intakeSnapshot,
    );
    if (
      !snapshot.success ||
      snapshot.data.source.id !== row.tuteeId ||
      snapshot.data.decisionPeriod.id !== row.termId
    )
      fail(
        "Legacy decline history requires its exact source and decision-period snapshot.",
      );
  }
  if (table === "HistoricalAcademicRecord") {
    if (!!row.tuteeId === !!row.tutorId)
      fail(
        "Historical academics require exactly one stable tuteeId or tutorId.",
      );
    if (!historicalYear.safeParse(row.schoolYear ?? null).success)
      fail("Historical schoolYear must be an adjacent reference year or null.");
    if (
      typeof row.source !== "string" ||
      !row.source.trim() ||
      row.source.length > 500
    )
      fail(
        "Historical academics require original source evidence (at most 500 characters).",
      );
    if (
      row.rawGrade != null &&
      (typeof row.rawGrade !== "string" || row.rawGrade.length > 200)
    )
      fail(
        "Historical rawGrade must be text (at most 200 characters) or null.",
      );
    if (
      typeof row.originalConfirmedAt === "string" &&
      Date.parse(row.originalConfirmedAt) > Date.now()
    )
      fail("Original confirmation evidence cannot be in the future.");
    if (
      String(row.id).startsWith("legacy-") &&
      row.id !==
        legacyAcademicRecordId(
          row.tuteeId ? "TUTEE" : "TUTOR",
          String(row.tuteeId ?? row.tutorId),
        )
    )
      fail(
        "Reserved legacy academic IDs must identify their exact participant.",
      );
  }
  if (table === "Term" && row.active === true)
    fail("Imported terms must be inactive (active=false).");
  for (const field of ["englishName", "name", "title"])
    if (field in row && typeof row[field] === "string" && !row[field].trim())
      fail(`${field} cannot be empty.`);
  if (
    "schoolYear" in row &&
    row.schoolYear !== null &&
    (typeof row.schoolYear !== "string" ||
      !/^\d{2}-\d{2}$/.test(row.schoolYear))
  )
    fail("schoolYear must use YY-YY.");
  if ("month" in row && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(row.month)))
    fail("month must use YYYY-MM.");
  const isZeroNoSessionWindow =
    table === "Session" &&
    Number(row.startMin) === 0 &&
    Number(row.endMin) === 0 &&
    (row.tutorStatus === "TUTOR_ABSENT" || Number(row.shFactor) <= 1);
  if (
    "startMin" in row &&
    !isZeroNoSessionWindow &&
    (!(Number(row.startMin) >= 0) ||
      !(Number(row.endMin) > Number(row.startMin)) ||
      Number(row.endMin) > 1440)
  )
    fail("Times must satisfy 0 <= startMin < endMin <= 1440.");
  if (
    "dayOfWeek" in row &&
    (Number(row.dayOfWeek) < 1 || Number(row.dayOfWeek) > 7)
  )
    fail("dayOfWeek must be between 1 and 7.");
  for (const field of ["amount", "hours", "shCount", "shFactor", "durationMin"])
    if (field in row && Number(row[field]) < 0)
      fail(`${field} cannot be negative.`);
  if (
    table === "Session" &&
    (new Date(String(row.date)).getTime() > Date.now() ||
      Number(row.durationMin) !== Number(row.endMin) - Number(row.startMin))
  )
    fail(
      "Sessions must be in the past and durationMin must match start/end times.",
    );
  for (const [field, value] of Object.entries(row))
    if (
      field.startsWith("rating") &&
      value !== null &&
      (Number(value) < 1 || Number(value) > 5)
    )
      fail(`${field} must be between 1 and 5.`);
  const historicalError = recordTransferImportError(table, row);
  if (historicalError) fail(historicalError);
}

async function assertHistoricalSurveyTarget(
  tx: TransactionDb,
  surveyId: string,
) {
  const survey = await tx.studentSurvey.findUnique({
    where: { id: surveyId },
    select: { state: true, intakeTermId: true, tuteeId: true },
  });
  if (!survey) return;
  if (survey.state === "OPEN")
    fail(
      "Historical student signup records require a closed (terminal) StudentSurvey.",
    );
  const [term, tutee] = await Promise.all([
    tx.term.findUnique({
      where: { id: survey.intakeTermId },
      select: { active: true },
    }),
    survey.tuteeId
      ? tx.tutee.findUnique({
          where: { id: survey.tuteeId },
          select: { status: true },
        })
      : Promise.resolve(null),
  ]);
  if (term?.active)
    fail(
      "Historical student signup records require a survey in an inactive term.",
    );
  if (tutee && tutee.status !== "INACTIVE")
    fail("Historical student signup records require an inactive tutee.");
}

async function assertHistoricalAcademicUserTarget(
  tx: TransactionDb,
  userId: string,
  schoolYear: unknown,
  checkExistingProfile: boolean,
) {
  const [activeTerm, user, existingProfile] = await Promise.all([
    tx.term.findFirst({
      where: { active: true },
      select: { schoolYear: true },
    }),
    tx.user.findUnique({
      where: { id: userId },
      select: {
        mergedIntoId: true,
        recoveryVoidedAt: true,
        crewStatus: true,
        schoolDeparture: { select: { reason: true } },
        tutor: { select: { status: true } },
        student: { select: { status: true } },
      },
    }),
    checkExistingProfile
      ? tx.academicProfile.findUnique({
          where: { userId },
          select: {
            schoolYear: true,
            status: true,
            reconfirmRequired: true,
          },
        })
      : Promise.resolve(null),
  ]);
  if (
    activeTerm &&
    typeof schoolYear === "string" &&
    schoolYear === activeTerm.schoolYear
  )
    fail(
      "Historical academic records cannot target the active school year. Use the academic workflow for current standing.",
    );
  if (
    existingProfile &&
    ((activeTerm?.schoolYear != null &&
      existingProfile.schoolYear === activeTerm.schoolYear) ||
      (!["GRADUATED", "NOT_APPLICABLE"].includes(existingProfile.status) &&
        !existingProfile.reconfirmRequired))
  )
    fail(
      "Historical academic confirmations require an inactive or reconfirmation-pending academic profile outside the active school year.",
    );
  const activeParticipant = isActiveParticipantUser(
    user
      ? {
          mergedIntoId: user.mergedIntoId,
          recoveryVoidedAt: user.recoveryVoidedAt,
          crewStatus: user.crewStatus,
          schoolDepartureReason: user.schoolDeparture?.reason ?? null,
          tutorStatus: user.tutor?.status ?? null,
          studentStatus: user.student?.status ?? null,
        }
      : null,
  );
  if (activeParticipant)
    fail(
      "Historical academic records require an inactive, departed, or retired account. Use the academic workflow for current participants.",
    );
}

/** Child-only archives must not bypass the lifecycle boundary of their parent.
 * Parents earlier in RECORD_TABLES include this batch's inserted rows. */
export async function validateHistoricalTargets(
  tx: TransactionDb,
  table: Table,
  row: Row,
  insertedPatrolIds: ReadonlySet<string>,
  insertedSessionIds: ReadonlySet<string>,
  batchTuteeOwnerIds: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const now = new Date();
  if (table === "Tutee" && typeof row.intakeTermId === "string") {
    const term = await tx.term.findUnique({
      where: { id: row.intakeTermId },
      select: { active: true },
    });
    if (term?.active)
      fail(
        "Historical tutees require an inactive intake term. Use the signup or roster workflow for current participation.",
      );
  }
  if (table === "PairingTutee") {
    const [pairing, tutee] = await Promise.all([
      typeof row.pairingId === "string"
        ? tx.pairing.findUnique({
            where: { id: row.pairingId },
            select: { term: { select: { active: true } } },
          })
        : Promise.resolve(null),
      typeof row.tuteeId === "string"
        ? tx.tutee.findUnique({
            where: { id: row.tuteeId },
            select: { status: true },
          })
        : Promise.resolve(null),
    ]);
    if (pairing?.term.active)
      fail(
        "Historical pairing memberships require a pairing in an inactive term. Use Pairings to manage current assignments.",
      );
    if (tutee && tutee.status !== "INACTIVE")
      fail(
        "Historical pairing memberships require an inactive tutee. Use Pairings to manage current assignments.",
      );
  }
  if (table === "Session" && typeof row.mergeGroupId === "string") {
    const mergeSiblings = await tx.session.findMany({
      where: {
        OR: [{ id: row.mergeGroupId }, { mergeGroupId: row.mergeGroupId }],
      },
      select: {
        id: true,
        pairing: { select: { term: { select: { active: true } } } },
      },
    });
    for (const sibling of mergeSiblings) {
      if (sibling.pairing.term.active)
        fail(
          "Historical sessions cannot share a mergeGroupId with a session in an active term.",
        );
      if (!insertedSessionIds.has(sibling.id)) {
        const importedSibling = await tx.importedRecordProvenance.findUnique({
          where: {
            entity_recordId: { entity: "Session", recordId: sibling.id },
          },
          select: { recordId: true },
        });
        if (!importedSibling)
          fail(
            "Historical sessions cannot share a mergeGroupId with a native session record.",
          );
      }
    }
  }
  if (table === "SessionTutee") {
    const [session, tutee] = await Promise.all([
      typeof row.sessionId === "string"
        ? tx.session.findUnique({
            where: { id: row.sessionId },
            select: { pairing: { select: { term: { select: { active: true } } } } },
          })
        : Promise.resolve(null),
      typeof row.tuteeId === "string"
        ? tx.tutee.findUnique({
            where: { id: row.tuteeId },
            select: { status: true },
          })
        : Promise.resolve(null),
    ]);
    if (session?.pairing.term.active)
      fail(
        "Historical session attendance requires a session in an inactive term. Use Attendance for current sessions.",
      );
    if (tutee && tutee.status !== "INACTIVE")
      fail(
        "Historical session attendance requires an inactive tutee. Use Attendance for current participation.",
      );
  }
  if (table === "SessionFlag" && typeof row.sessionId === "string") {
    const session = await tx.session.findUnique({
      where: { id: row.sessionId },
      select: {
        tutorId: true,
        pairing: { select: { term: { select: { active: true } } } },
      },
    });
    if (session?.pairing.term.active)
      fail(
        "Historical session flags require a session in an inactive term. Use Session Flags for current discrepancies.",
      );
    if (
      session &&
      typeof row.tutorId === "string" &&
      session.tutorId !== row.tutorId
    )
      fail("Session flag tutor must match its session.");
  }
  if (table === "ServiceHourAdjustment") {
    const [activeTerm, tutor] = await Promise.all([
      tx.term.findFirst({
        where: { active: true },
        select: { schoolYear: true, quarter: true },
      }),
      typeof row.tutorId === "string"
        ? tx.tutor.findUnique({
            where: { id: row.tutorId },
            select: { status: true },
          })
        : Promise.resolve(null),
    ]);
    if (
      activeTerm &&
      row.schoolYear === activeTerm.schoolYear &&
      row.quarter === activeTerm.quarter
    )
      fail(
        "Historical service-hour adjustments cannot target the active term. Use Service Hours to manage current adjustments.",
      );
    if (tutor && ["ACTIVE", "PENDING"].includes(tutor.status))
      fail(
        "Historical service-hour adjustments require an inactive tutor. Use Service Hours for current tutors.",
      );
    if (typeof row.id === "string" && row.id.startsWith("flag:")) {
      const flag = await tx.sessionFlag.findUnique({
        where: { id: row.id.slice(5) },
        select: {
          id: true,
          tutorId: true,
          session: {
            select: {
              pairing: { select: { term: { select: { active: true } } } },
            },
          },
        },
      });
      if (flag) {
        if (flag.session.pairing.term.active)
          fail(
            "Historical flag penalty adjustments cannot reference a session flag in an active term.",
          );
        if (typeof row.tutorId === "string" && flag.tutorId !== row.tutorId)
          fail("Flag penalty adjustment tutor must match its session flag.");
        const importedFlag = await tx.importedRecordProvenance.findUnique({
          where: {
            entity_recordId: { entity: "SessionFlag", recordId: flag.id },
          },
          select: { recordId: true },
        });
        if (!importedFlag)
          fail(
            "Historical flag penalty adjustments cannot attach to a live native session flag.",
          );
      }
    }
  }
  if (
    [
      "DisciplinaryCard",
      "TuteeAvailability",
      "TuteeRequestInvalidity",
    ].includes(table) &&
    typeof row.tuteeId === "string"
  ) {
    const target = await tx.tutee.findUnique({
      where: { id: row.tuteeId },
      select: { status: true, intakeTermId: true },
    });
    if (target && target.status !== "INACTIVE")
      fail(
        "Historical discipline, availability and signup screening require an inactive tutee. Use the current workflow to change current participation.",
      );
    if (table === "TuteeRequestInvalidity" && target?.intakeTermId) {
      const term = await tx.term.findUnique({
        where: { id: target.intakeTermId },
        select: { active: true },
      });
      if (term?.active)
        fail(
          "Historical signup screening requires an inactive intake term. Use the current signup review workflow for this term.",
        );
    }
    if (table === "DisciplinaryCard" && typeof row.sessionId === "string") {
      const session = await tx.session.findUnique({
        where: { id: row.sessionId },
        select: { pairing: { select: { term: { select: { active: true } } } } },
      });
      if (session?.pairing.term.active)
        fail(
          "Historical disciplinary cards cannot reference a session in an active term.",
        );
    }
  }
  if (table === "HistoricalAcademicRecord") {
    const tutorId = typeof row.tutorId === "string" ? row.tutorId : null;
    const tuteeId = typeof row.tuteeId === "string" ? row.tuteeId : null;
    const [
      activeTerm,
      tutor,
      tutee,
      linkedUsers,
      retainedTutors,
      retainedStudents,
    ] = await Promise.all([
      tx.term.findFirst({
        where: { active: true },
        select: { schoolYear: true },
      }),
      tutorId
        ? tx.tutor.findUnique({
            where: { id: tutorId },
            select: { status: true },
          })
        : Promise.resolve(null),
      tuteeId
        ? tx.tutee.findUnique({
            where: { id: tuteeId },
            select: { status: true, intakeTermId: true },
          })
        : Promise.resolve(null),
      tutorId || tuteeId
        ? tx.user.findMany({
            where: {
              OR: [
                ...(tutorId ? [{ tutorId: { in: [tutorId] } }] : []),
                ...(tuteeId ? [{ studentId: { in: [tuteeId] } }] : []),
              ],
            },
            select: { id: true },
          })
        : Promise.resolve([]),
      tutorId
        ? tx.tutorProfileOwnership.findMany({
            where: { tutorId: { in: [tutorId] } },
            select: { userId: true },
          })
        : Promise.resolve([]),
      tuteeId
        ? tx.studentProfileOwnership.findMany({
            where: { tuteeId: { in: [tuteeId] } },
            select: { userId: true },
          })
        : Promise.resolve([]),
    ]);
    const tuteeIntakeTerm = tutee?.intakeTermId
      ? await tx.term.findUnique({
          where: { id: tutee.intakeTermId },
          select: { active: true },
        })
      : null;
    const ownerIds = [
      ...new Set([
        ...linkedUsers.map((u) => u.id),
        ...retainedTutors.map((r) => r.userId),
        ...retainedStudents.map((r) => r.userId),
        ...(tuteeId ? [...(batchTuteeOwnerIds.get(tuteeId) ?? [])] : []),
      ]),
    ];
    const ownerUsers = ownerIds.length
      ? await tx.user.findMany({
          where: { id: { in: ownerIds } },
          select: {
            mergedIntoId: true,
            recoveryVoidedAt: true,
            crewStatus: true,
            schoolDeparture: { select: { reason: true } },
            tutor: { select: { status: true } },
            student: { select: { status: true } },
          },
        })
      : [];
    const academicTargetError = historicalAcademicRecordTargetError({
      schoolYear: row.schoolYear,
      activeTermSchoolYear: activeTerm?.schoolYear ?? null,
      tutorStatus: tutor?.status ?? null,
      tuteeStatus: tutee?.status ?? null,
      tuteeIntakeTermActive: Boolean(tuteeIntakeTerm?.active),
      linkedUsers: ownerUsers.map((owner) => ({
        mergedIntoId: owner.mergedIntoId,
        recoveryVoidedAt: owner.recoveryVoidedAt,
        crewStatus: owner.crewStatus,
        schoolDepartureReason: owner.schoolDeparture?.reason ?? null,
        tutorStatus: owner.tutor?.status ?? null,
        studentStatus: owner.student?.status ?? null,
      })),
    });
    if (academicTargetError) fail(academicTargetError);
  }
  if (table === "TutorStatusRequest" && typeof row.tutorId === "string") {
    const target = await tx.tutor.findUnique({
      where: { id: row.tutorId },
      select: { status: true },
    });
    const statusError = tutorStatusRequestTargetError({
      tutorStatus: target?.status ?? null,
    });
    if (statusError) fail(statusError);
  }
  if (table === "CrewStatusRequest" && typeof row.userId === "string") {
    const target = await tx.user.findUnique({
      where: { id: row.userId },
      select: {
        crewStatus: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        schoolDeparture: { select: { reason: true } },
      },
    });
    const crewError = crewStatusRequestTargetError(
      target
        ? {
            crewStatus: target.crewStatus,
            mergedIntoId: target.mergedIntoId,
            recoveryVoidedAt: target.recoveryVoidedAt,
            schoolDepartureReason: target.schoolDeparture?.reason ?? null,
          }
        : null,
    );
    if (crewError) fail(crewError);
  }
  if (table === "LegacySignupDecline") {
    const tuteeId = typeof row.tuteeId === "string" ? row.tuteeId : "";
    const termId = typeof row.termId === "string" ? row.termId : "";
    const [source, term, surveyCount, activeLinks] = await Promise.all([
      tuteeId
        ? tx.tutee.findUnique({
            where: { id: tuteeId },
            select: { status: true, intakeTermId: true },
          })
        : Promise.resolve(null),
      termId
        ? tx.term.findUnique({
            where: { id: termId },
            select: { active: true },
          })
        : Promise.resolve(null),
      tuteeId
        ? tx.studentSurvey.count({ where: { tuteeId } })
        : Promise.resolve(0),
      tuteeId
        ? tx.pairingTutee.count({
            where: {
              tuteeId,
              pairing: { term: { active: true } },
            },
          })
        : Promise.resolve(0),
    ]);
    const intakeTerm = source?.intakeTermId
      ? await tx.term.findUnique({
          where: { id: source.intakeTermId },
          select: { active: true },
        })
      : null;
    // CSV restores retained history; it cannot decline live enrollment.
    const declineError = legacySignupDeclineTargetError({
      tuteeStatus: source?.status ?? null,
      termExists: term != null,
      termActive: Boolean(term?.active),
      intakeTermActive: Boolean(intakeTerm?.active),
      surveyCount,
      activePairingCount: activeLinks,
    });
    if (declineError) fail(declineError);
  }
  if (table === "TuteeRemovalRequest") {
    const [tutee, activeTerm] = await Promise.all([
      typeof row.tuteeId === "string"
        ? tx.tutee.findUnique({
            where: { id: row.tuteeId },
            select: { status: true },
          })
        : Promise.resolve(null),
      tx.term.findFirst({
        where: { active: true },
        select: { schoolYear: true, quarter: true },
      }),
    ]);
    if (tutee && tutee.status !== "INACTIVE")
      fail(
        "Historical tutee removal requests require an inactive tutee. Use the removal workflow for current participants.",
      );
    if (
      activeTerm &&
      typeof row.removedPeriodKey === "string" &&
      row.removedPeriodKey.trim() ===
        `${activeTerm.schoolYear} ${activeTerm.quarter}`
    )
      fail(
        "Historical tutee removal requests cannot target the active term's period.",
      );
  }
  if (
    [
      "TutorAvailability",
      "TutorSubjectWillingness",
      "TutorQualification",
      "QualificationGrant",
    ].includes(table) &&
    typeof row.tutorId === "string"
  ) {
    const target = await tx.tutor.findUnique({
      where: { id: row.tutorId },
      select: { status: true },
    });
    if (target && ["ACTIVE", "PENDING"].includes(target.status))
      fail(
        "Historical availability, subject willingness and qualifications require an inactive tutor. Use the tutor workflow for current preferences and qualification decisions.",
      );
  }
  if (
    [
      "ApplicationSubjectIntent",
      "InterviewAssignment",
      "InterviewVote",
    ].includes(table) &&
    typeof row.applicationId === "string"
  ) {
    const target = await tx.tutorApplication.findUnique({
      where: { id: row.applicationId },
      select: { status: true },
    });
    if (target && ["PENDING", "INTERVIEW"].includes(target.status))
      fail(
        "Historical interview records require a completed application. Use Interviews to change a current application or panel.",
      );
  }
  if (table === "TutorMeeting" && typeof row.termId === "string") {
    const term = await tx.term.findUnique({
      where: { id: row.termId },
      select: { active: true },
    });
    if (term?.active)
      fail(
        "Historical meetings cannot belong to the active term. Create current meetings in Meetings.",
      );
  }
  if (table === "MeetingAttendance" && typeof row.meetingId === "string") {
    const meeting = await tx.tutorMeeting.findUnique({
      where: { id: row.meetingId },
      select: { date: true, term: { select: { active: true } } },
    });
    if (meeting && (meeting.date > now || meeting.term?.active))
      fail(
        "Historical meeting attendance requires a past meeting in an inactive term. Use Meetings for current and upcoming attendance and excuses.",
      );
  }
  if (table === "Patrol" && typeof row.termId === "string") {
    const term = await tx.term.findUnique({
      where: { id: row.termId },
      select: { active: true },
    });
    if (term?.active)
      fail(
        "Historical patrols cannot belong to the active term. Submit current observations through Patrol.",
      );
  }
  if (
    (table === "PatrolObservation" || table === "PatrolCreditWindow") &&
    typeof row.patrolId === "string"
  ) {
    const patrol = await tx.patrol.findUnique({
      where: { id: row.patrolId },
      select: {
        id: true,
        crewUserId: true,
        createdAt: true,
        creditAwardedAt: true,
        term: { select: { active: true } },
      },
    });
    if (patrol) {
      if (table === "PatrolCreditWindow" && patrol.crewUserId !== row.crewUserId)
        fail("credit owner must match the patrol author.");
      if (patrol.term?.active)
        fail(
          "Historical patrol evidence requires a patrol in an inactive term. Submit current observations through Patrol.",
        );
      const patrolCutoff = oldestLivePatrolBucketMs(now);
      if (
        patrol.createdAt.getTime() >= patrolCutoff ||
        (patrol.creditAwardedAt != null &&
          patrol.creditAwardedAt.getTime() >= patrolCutoff)
      )
        fail(
          "Historical patrol evidence cannot attach to a patrol inside the active 20-minute patrol credit cooldown window.",
        );
      if (!insertedPatrolIds.has(patrol.id)) {
        const importedParent = await tx.importedRecordProvenance.findUnique({
          where: {
            entity_recordId: { entity: "Patrol", recordId: patrol.id },
          },
          select: { recordId: true },
        });
        if (!importedParent)
          fail(
            "Historical patrol evidence cannot attach to a live native patrol record. Use Patrol Corrections to adjust native sweeps.",
          );
      }
    }
  }
  if (
    ["StudentSurvey", "StudentQuarterBlock"].includes(table) &&
    typeof row.intakeTermId === "string"
  ) {
    const term = await tx.term.findUnique({
      where: { id: row.intakeTermId },
      select: { active: true },
    });
    if (term?.active)
      fail(
        "Historical signup records and quarter restrictions require an inactive term. Use the current signup review workflow for this term.",
      );
    if (table === "StudentSurvey" && typeof row.tuteeId === "string") {
      const tutee = await tx.tutee.findUnique({
        where: { id: row.tuteeId },
        select: { status: true },
      });
      if (tutee && tutee.status !== "INACTIVE")
        fail("Historical student surveys require an inactive tutee.");
    }
    if (table === "StudentQuarterBlock") {
      if (typeof row.surveyId === "string")
        await assertHistoricalSurveyTarget(tx, row.surveyId);
      if (typeof row.legacyTuteeId === "string") {
        const tutee = await tx.tutee.findUnique({
          where: { id: row.legacyTuteeId },
          select: { status: true },
        });
        if (tutee && tutee.status !== "INACTIVE")
          fail("Historical quarter restrictions require an inactive tutee.");
      }
    }
  }
  if (
    (table === "StudentSignupRevision" || table === "StudentSignupAppeal") &&
    typeof row.surveyId === "string"
  ) {
    await assertHistoricalSurveyTarget(tx, row.surveyId);
  }
  if (table === "StudentRequestReview") {
    if (typeof row.surveyId === "string")
      await assertHistoricalSurveyTarget(tx, row.surveyId);
    if (typeof row.legacyIntakeTermId === "string") {
      const term = await tx.term.findUnique({
        where: { id: row.legacyIntakeTermId },
        select: { active: true },
      });
      if (!term || term.active)
        fail(
          "Historical student request reviews require an existing inactive legacyIntakeTermId.",
        );
    }
    if (typeof row.legacyTuteeId === "string") {
      const tutee = await tx.tutee.findUnique({
        where: { id: row.legacyTuteeId },
        select: { status: true },
      });
      if (tutee?.status !== "INACTIVE")
        fail(
          "Historical student request reviews require an existing inactive legacyTuteeId.",
        );
    }
    if (typeof row.pairingId === "string") {
      const pairing = await tx.pairing.findUnique({
        where: { id: row.pairingId },
        select: { term: { select: { active: true } } },
      });
      if (pairing?.term.active)
        fail(
          "Historical student request reviews cannot reference a pairing in an active term.",
        );
    }
  }
  if (table === "StudentFeedback") {
    const [tutee, session] = await Promise.all([
      typeof row.studentId === "string"
        ? tx.tutee.findUnique({
            where: { id: row.studentId },
            select: { status: true },
          })
        : Promise.resolve(null),
      typeof row.sessionId === "string"
        ? tx.session.findUnique({
            where: { id: row.sessionId },
            select: {
              pairing: { select: { term: { select: { active: true } } } },
            },
          })
        : Promise.resolve(null),
    ]);
    if (tutee && tutee.status !== "INACTIVE")
      fail("Historical student feedback requires an inactive tutee.");
    if (session?.pairing.term.active)
      fail(
        "Historical student feedback requires a session in an inactive term.",
      );
  }
  if (table === "StudentAppeal") {
    const [tutee, card] = await Promise.all([
      typeof row.studentId === "string"
        ? tx.tutee.findUnique({
            where: { id: row.studentId },
            select: { status: true },
          })
        : Promise.resolve(null),
      typeof row.cardId === "string"
        ? tx.disciplinaryCard.findUnique({
            where: { id: row.cardId },
            select: {
              tuteeId: true,
              reviewStatus: true,
              tutee: { select: { status: true } },
              session: {
                select: {
                  pairing: { select: { term: { select: { active: true } } } },
                },
              },
              excuse: {
                select: {
                  cohort: {
                    select: {
                      plan: { select: { term: { select: { active: true } } } },
                    },
                  },
                },
              },
            },
          })
        : Promise.resolve(null),
    ]);
    if (tutee && tutee.status !== "INACTIVE")
      fail("Historical student appeals require an inactive tutee.");
    if (card) {
      if (card.tuteeId !== row.studentId)
        fail(
          "Historical student appeals must match the disciplinary card's tutee.",
        );
      if (card.reviewStatus === "PENDING")
        fail(
          "Historical student appeals require a reviewed disciplinary card.",
        );
      if (card.tutee.status !== "INACTIVE")
        fail("Historical student appeals require an inactive tutee.");
      if (
        card.session?.pairing.term.active ||
        card.excuse?.cohort.plan.term.active
      )
        fail(
          "Historical student appeals cannot reference a disciplinary card from an active term.",
        );
    }
  }
  if (
    table === "StudentProfileOwnership" &&
    typeof row.tuteeId === "string"
  ) {
    const [linked, tutee] = await Promise.all([
      tx.user.findUnique({
        where: { studentId: row.tuteeId },
        select: { id: true },
      }),
      tx.tutee.findUnique({
        where: { id: row.tuteeId },
        select: { status: true },
      }),
    ]);
    if (linked && linked.id !== row.userId)
      fail("this student profile belongs to another account.");
    if (tutee && tutee.status !== "INACTIVE")
      fail(
        "Historical student profile ownership requires an inactive tutee.",
      );
  }
  if (table === "SchoolCalendarDay" && typeof row.date === "string") {
    const timeZone = await getProgramTimeZone(tx);
    const programToday = programDateKey(now, timeZone);
    if (row.date >= programToday)
      fail(
        "Historical school calendar days must be strictly before today in the program time zone. Manage current and upcoming overrides in School Calendar.",
      );
  }
  if (
    (table === "AcademicProfile" || table === "AcademicConfirmation") &&
    typeof row.userId === "string"
  ) {
    await assertHistoricalAcademicUserTarget(
      tx,
      row.userId,
      row.schoolYear,
      table === "AcademicConfirmation",
    );
  }
  if (table === "AnnouncementAck" && typeof row.announcementId === "string") {
    const announcement = await tx.announcement.findUnique({
      where: { id: row.announcementId },
      select: { active: true },
    });
    if (announcement && announcement.active !== false)
      fail(
        "Historical announcement acknowledgements require an inactive announcement (active=false).",
      );
  }
  if (
    table === "PolicyAcceptance" &&
    typeof row.slug === "string" &&
    typeof row.revision === "string"
  ) {
    const current = await publishedPolicy(tx, row.slug);
    if (current?.revision === row.revision)
      fail(
        "Historical policy acceptance cannot match the current published policy revision. Participants must accept current policies directly.",
      );
  }
}
