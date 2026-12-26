import "server-only";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { normalizeGrade } from "~/lib/academics";

/**
 * Observer responses are a separate read model, not a copy of a staff record with
 * known secrets removed. Each procedure opts into fields and nested relations here;
 * new database columns/JSON/relation includes are private until explicitly reviewed.
 * Scalars cannot smuggle objects or arrays through an otherwise permitted field.
 */
const scalar = z
  .union([z.string(), z.number(), z.boolean(), z.date()])
  .nullish();
// Projection emits null even when a source omitted the private field. Zod 4
// requires unknown-valued keys unless their absence is explicitly accepted.
const hidden = z
  .unknown()
  .optional()
  .transform(() => null);
function summary(fields: string, relations: z.ZodRawShape = {}, redacted = "") {
  return z.object({
    ...Object.fromEntries(
      fields
        .split(/\s+/)
        .filter(Boolean)
        .map((key) => [key, scalar]),
    ),
    ...Object.fromEntries(
      redacted
        .split(/\s+/)
        .filter(Boolean)
        .map((key) => [key, hidden]),
    ),
    ...relations,
  });
}
const list = (model: z.ZodTypeAny) => z.array(model);
const strings = z.array(z.string());
// Legacy roster/report grade strings may contain arbitrary input. Only recognized
// school-grade notation belongs in a summary; other academic text stays private.
const schoolGrade = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((value) =>
    normalizeGrade(value).gradeLevel === null ? null : value,
  );
const person = summary(
  "id englishName name username alternativeNames",
  {},
  "email",
);
const academic = summary(
  "status gradeLevel schoolYear confirmedAt expectedGraduationYear needsConfirmation",
  {},
  "rawGrade",
);
const account = summary(
  "id name username alternativeNames profileVersion tutorAccessRevoked suspendedAt emailVerifiedAt mustChangePassword createdAt",
  { academicProfile: academic.nullish() },
  "email",
);
const tutor = summary(
  "id firstName lastName englishName preferredName legacyName nameFieldsConfirmed alternativeNames username status gradeLevel academicallyGraduated gradeSchoolYear gradeConfirmedAt createdAt updatedAt",
  { user: account.nullish(), academic: academic.optional() },
  "email",
);
const slot = summary("id label dayOfWeek startMin endMin active createdAt");
const term = summary(
  "id schoolYear quarter name startDate endDate signupOpensAt signupEnabled signupClosesAt tutorSignupEnabled tutorSignupOpensAt tutorSignupClosesAt tutorSignupPreviewUrl signupPreviewUrl active createdAt",
);
const level = summary("id name prefix rank apScored active createdAt");
const group = summary("id name rank createdAt");
const subject = summary("id name baseName groupId levelId active createdAt", {
  level: level.nullish(),
  group: group.nullish(),
});
const room = summary("id name patrolOrder restrictToAllowedSlots createdAt", {
  allowedSlots: list(summary("slotId")).optional(),
  unavailabilities: list(
    summary("id roomId dayOfWeek startMin endMin createdAt", {}, "reason"),
  ).optional(),
});
const tutee = summary(
  "id englishName firstName lastName preferredName legacyName alternativeNames gradeLevel academicallyGraduated status firstChoiceId secondChoiceId signedRulebook signedAt createdAt updatedAt signupSource intakeTermId signupSubmittedAt historical historicalGrade",
  {
    isInvalid: z.boolean().optional(),
    gradeLevel: schoolGrade,
    user: account.nullish(),
    owner: account.nullish(),
    academic: academic.optional(),
    enrollmentPeriod: summary("schoolYear quarter").nullish(),
    enrollmentCorrection: summary("schoolYear", {
      rawGrade: schoolGrade,
    }).nullish(),
    enrollmentOriginal: summary("schoolYear academicallyGraduated", {
      rawGrade: schoolGrade,
    }).nullish(),
    firstChoice: subject.nullish(),
    secondChoice: subject.nullish(),
    availabilities: list(summary("tuteeId slotId", { slot })).optional(),
  },
  "email phone preferredContact contactMissingPhone notes signatureName bannedMatch",
);
// Observers need persisted room intent/shortage to read the timetable honestly. Draft
// versions and the internal shortage deduplication signature remain staff-only fields.
const pairing = summary(
  "id subject dayOfWeek startMin endMin createdAt tutorId termId roomId timeSlotId groupId scheduleConfirmed roomMode roomNeedsAssignment",
  {
    tutor,
    room: room.nullish(),
    term,
    timeSlot: slot.nullish(),
    tutees: list(summary("pairingId tuteeId", { tutee })),
  },
);
const session = summary(
  "id date tutorStatus startMin endMin ratingPreparedness ratingParticipation ratingUnderstanding ratingBehavior ratingProgress month schoolYear quarter durationMin shFactor shCount createdAt updatedAt mergeGroupId pairingId timeSlotId tutorId actualRoomId online",
  {
    tutor: person.optional(),
    pairing: summary("subject"),
    tutees: list(
      summary("sessionId tuteeId status", { tutee: person }, "absenceReason"),
    ),
  },
  "comments tutorAbsentReason",
);
const application = summary(
  "id name firstName lastName preferredName alternativeNames type requestedTutorId requestedSubjectId status createdAt updatedAt interviewAt interviewCompletedAt interviewDurationMin interviewSchoolYear interviewQuarter decidedAt decidedByTutorId recalledAt",
  {
    isInvalid: z.boolean().optional(),
    subjectIntents: list(
      summary(
        "id applicationId subjectId taken hasApScore selfStudied",
        {
          subject,
        },
        "grade apScore selfStudyNote",
      ),
    ),
    interviewers: list(
      summary("applicationId tutorId isHead attended createdAt", {
        tutor: person,
      }),
    ),
    votes: list(summary("accept", { tutor: person }, "comment")),
    decidedByTutor: person.nullish(),
  },
  "email preferredContact decisionComment qualificationReason",
);
const attendanceCounts = "present excused unexcused";
const hours = "earned extras punishments total";
const tutorHours = summary(`tutorId englishName active sessions ${hours}`);
const request = summary(
  "id kind createdAt eligibleAt approvable affectedTutees",
  { tutor: person },
  "reason",
);
const removal = summary(
  "id kind createdAt eligibleAt resolvedAt period tutorName subject",
  { tutee: person },
  "reason",
);
const window = summary("enabled opensAt closesAt previewUrl");
const policy = summary(
  "id slug locale title body version updatedAt archivedByName archivedAt",
  {
    updatedBy: person.nullish(),
  },
);

/** Published program prose is intentional: the publication workflow explicitly
 * includes Viewer oversight, even for announcements with a selected tutor audience. */
const announcement = summary(
  "id title body pinned active createdAt audienceRestricted",
  { createdBy: person, recipientTutorIds: strings, _count: summary("acks") },
);

/** Never derive this label from action, details, undoData, or their contents. Legacy
 * audit actions include appeal decisions and correction explanations verbatim. */
const audit = summary(
  "id createdAt userId userName kind operation entity entityId approvalId undone",
  {},
  "details undoData",
).transform((row) => ({
  ...row,
  action:
    row.kind === "DECISION"
      ? "Management decision"
      : row.kind === "SUBMISSION"
        ? "Management submission"
        : row.kind === "CANCELLATION"
          ? "Management cancellation"
          : "Management action",
}));

const report = summary("", {
  scope: summary("label schoolYear masked", {
    quarters: strings,
    window: summary("start end").nullable(),
  }),
  summary: summary("sessions", {
    hours: summary(hours),
    attendance: summary(attendanceCounts),
    counts: summary(
      "tutorsServed tuteesServed signups cards meetings applications removals statusRequests patrols flags",
    ),
  }),
  tutors: list(tutorHours),
  meetingStats: list(summary(`tutorId tutor ${attendanceCounts}`)),
  crewStats: list(summary("userId member patrols hours")),
  flags: list(summary("id date tutor subject expected observed state")),
  sessions: list(
    summary(
      "id date tutor subject tutorStatus shCount",
      {
        tutees: list(summary("name status")),
      },
      "comments",
    ),
  ),
  cards: list(
    summary("id date tutee color source reviewStatus issuedBy", {}, "reason"),
  ),
  meetings: list(summary(`id title date ${attendanceCounts}`)),
  adjustments: list(summary("id date tutor type amount", {}, "reason")),
  applications: list(summary("id date name status", {}, "contact")),
  signups: list(
    summary(
      "id date name grade status firstChoice secondChoice",
      { grade: schoolGrade },
      "contact",
    ),
  ),
  removals: list(summary("id date tutee kind state")),
  statusRequests: list(summary("id date tutor kind state")),
  truncation: summary("limit truncated", {
    sections: summary(
      "sessions cards meetings adjustments flags applications signups removals statusRequests",
    ),
  }),
});

/** Complete inventory of observer-accessible management read models. Do not add a
 * passthrough model: every relation, array item and JSON object needs its own shape. */
export const managementReadModels = {
  "admin.tutors": list(tutor),
  "admin.tuteeStats": z.record(
    z.string(),
    summary(
      `sessions ${attendanceCounts} validYellow validRed effectiveReds removalPending`,
    ),
  ),
  "admin.tutees": list(tutee),
  "admin.rooms": list(room),
  "admin.terms": list(term),
  "admin.subjects": list(subject),
  "admin.subjectEligibility": list(summary("tutorId subjectId")),
  "admin.courseGroups": list(group.extend({ subjects: list(subject) })),
  "admin.subjectLevels": list(level),
  "admin.timeSlots": list(slot),
  "admin.pairings": list(pairing),
  "admin.sessions": list(session),
  "admin.currentPeriod": summary(
    "termId schoolYear quarter semester name signupOpensAt signupPreviewUrl signupIsOpen",
    {
      recruitment: summary("", { tutor: window, tutee: window }),
      next: summary(
        "schoolYear quarter semester name crossesSemester crossesYear graduates",
      ),
    },
  ).nullable(),
  "admin.periods": list(summary("schoolYear quarter active")),
  "admin.periodSummary": summary("", {
    scope: summary("schoolYear label", { quarters: strings }),
    rows: list(
      summary(`tutorId englishName active sessions adjustmentCount ${hours}`),
    ),
    totals: summary(`sessions ${hours} ${attendanceCounts}`),
  }),
  "admin.periodReport": report,
  "admin.meetingPeriods": summary("outsideUpcoming quarters", {
    current: summary("key label").nullable(),
    history: list(summary("key label count")),
    terms: list(
      summary("id schoolYear quarter name active startDate endDate createdAt"),
    ).optional(),
  }),
  "admin.meetings": list(
    summary("id title date createdAt termId", {
      attendances: list(
        summary(
          "id status excusedAt meetingId tutorId",
          { tutor: person },
          "reason",
        ),
      ),
    }),
  ),
  "admin.adjustments": list(
    summary(
      "id month schoolYear quarter type amount createdAt tutorId",
      {
        tutor: person,
        source: z
          .object({
            kind: z.enum(["INDEPENDENT", "INTERVIEW"]),
            canDelete: z.boolean().transform(() => false),
            correctionHref: hidden,
          })
          .optional(),
      },
      "reason",
    ),
  ),
  "admin.tutorApplications": list(application),
  "admin.tutorRequests": list(request),
  "admin.tuteeRemovalRequests": summary("", {
    pendingOptOuts: list(removal),
    finalized: list(removal),
  }),
  "admin.patrolOrder": list(summary("id name patrolOrder")),
  "admin.crewRoster": list(
    summary(
      "id name canonicalName username tutor crewOnly status patrols hours",
    ),
  ),
  "admin.crewSummary": summary(
    "patrols hours openFlags members openApplications openRequests",
  ),
  "admin.crewApplications": list(
    summary(
      "id name gradeLevel createdAt",
      {},
      "email preferredContact message",
    ),
  ),
  "admin.crewIssuedCodes": list(summary("id name expiresAt", {}, "code")),
  "admin.crewRequests": list(
    summary(
      "id kind member canonicalName username eligibleAt approvable createdAt",
      {},
      "reason",
    ),
  ),
  "admin.sessionFlags": list(
    summary(
      // Recorded state is public summary data; reviewer identity and decision
      // notes remain explicitly redacted even as filtered reads include history.
      "id state expected observed createdAt tutor subject room date startMin endMin",
      {},
      "decisionNote resolvedByName",
    ),
  ),
  "admin.registrationCodes": list(
    summary(
      "id kind issuedByName tutorName fromApplication source statusReason createdAt expiresAt status",
      {},
      "code email label issuedByEmail applicationId",
    ),
  ),
  "admin.policies": list(policy),
  "admin.policyArchives": list(policy),
  "admin.policyArchiveBody": policy.nullable(),
  "admin.dashboardSummary": summary(
    "pairingsCount activeTutees inactiveTutees pendingTutees",
    {
      recentSessions: list(
        summary("id date tutorStatus shCount", {
          tutor: person,
          pairing: summary("subject"),
          tutees: list(summary("tuteeId", { tutee: person })),
        }),
      ),
    },
  ),
  "admin.activityFeed": summary("pendingSignupCount", {
    elevated: z.boolean().transform(() => false),
    features: z.object({ CREW: z.boolean(), DISCIPLINE: z.boolean() }),
    summary: hidden,
    pendingTutees: list(
      summary("id englishName createdAt ownerUsername", {
        firstChoice: summary("name").nullish(),
      }),
    ),
    openApps: list(summary("id name status interviewerCount voteCount")),
    openRequests: list(
      summary("id kind eligibleAt approvable", { tutor: person }),
    ),
    openTuteeRequests: list(
      summary("id eligibleAt tutorName", { tutee: person }),
    ),
    openFlags: list(
      summary("id date tutor subject expected observed", {}, "decisionNote"),
    ),
    openCrewApps: list(summary("id name gradeLevel createdAt")),
    openCrewReqs: list(
      summary("id kind member canonicalName username eligibleAt approvable"),
    ),
    pendingCards: list(
      summary(
        "id color source",
        { tutee: person, issuedByTutor: person.nullish() },
        "reason",
      ),
    ),
    recentSessions: list(
      summary("id date shCount tutorStatus", {
        tutor: person,
        pairing: summary("subject"),
      }),
    ),
  }),
  "admin.announcements": list(announcement),
  "admin.announcementCandidates": list(
    summary("id name gradeLevel status activeTutees", { subjects: strings }),
  ),
  "admin.disciplinaryCards": list(
    summary(
      "id color source reviewStatus createdAt updatedAt",
      {
        tutee: person,
        issuedByTutor: person.nullish(),
        session: summary("date").nullish(),
      },
      "reason reviewNote",
    ),
  ),
  "admin.auditLog": list(audit),
  "admin.auditLogPage": summary("hasMore", { entries: list(audit) }),
  "admin.pendingSignupCount": summary("count"),
  "admin.auditFilterOptions": summary("", {
    users: list(summary("id label username former")),
    operations: strings,
    entities: strings,
  }),
  "corrections.attendance": list(session),
  "corrections.patrols": list(
    summary(
      "id crewUserId termId hours createdAt updatedAt",
      {
        crewUser: person,
        observations: list(
          summary("id patrolId roomId headcount observedAt", { room }),
        ),
      },
      "note",
    ),
  ),
} satisfies Record<string, z.ZodTypeAny>;

export function projectManagementRead(path: string, data: unknown): unknown {
  const model = Object.hasOwn(managementReadModels, path)
    ? managementReadModels[path as keyof typeof managementReadModels]
    : undefined;
  if (!model)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This management read has no observer projection.",
    });
  const result = model.safeParse(data);
  // Output validation failures must not echo private data or Zod paths to callers.
  if (!result.success)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Management summary unavailable.",
    });
  return result.data;
}
