const terminalStates: Record<
  string,
  { field: string; values: readonly string[] }
> = {
  TutorApplication: {
    field: "status",
    values: ["ACCEPTED", "REJECTED", "RECALLED"],
  },
  CrewApplication: { field: "status", values: ["ACCEPTED", "REJECTED"] },
  TutorQualification: { field: "status", values: ["APPROVED", "REJECTED"] },
  TutorStatusRequest: {
    field: "state",
    values: ["APPROVED", "DENIED", "RECALLED"],
  },
  TuteeRemovalRequest: {
    field: "state",
    values: ["APPROVED", "DENIED", "RECALLED", "REINSTATED"],
  },
  CrewStatusRequest: {
    field: "state",
    values: ["APPROVED", "DENIED", "RECALLED"],
  },
  StudentRequestReview: {
    field: "state",
    values: ["APPROVED", "DENIED", "RECALLED", "REINSTATED"],
  },
  StudentSignupAppeal: { field: "state", values: ["ACCEPTED", "REJECTED"] },
  StudentAppeal: { field: "state", values: ["UPHELD", "REJECTED"] },
  SessionFlag: {
    field: "state",
    values: ["DISMISSED", "WARNED", "PENALIZED", "ESCALATED"],
  },
  StudentSurvey: {
    field: "state",
    values: ["RECALLED", "DISQUALIFIED", "ABORTED", "INVALID_REJECTED"],
  },
  DisciplinaryCard: { field: "reviewStatus", values: ["VALID", "INVALID"] },
};

function timestamp(value: unknown) {
  if (value instanceof Date) return value.getTime();
  return typeof value === "string" || typeof value === "number"
    ? new Date(value).getTime()
    : Number.NaN;
}

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

/** Archive admission is separate from normal creation defaults. Run only for
 * new IDs: an identical export/reimport must not reclassify current native work. */
export function historicalImportError(
  table: string,
  row: Record<string, unknown>,
  now = new Date(),
): string | null {
  if (
    table === "Tutor" &&
    !["GRADUATED", "OPTED_OUT", "ARCHIVED", "TRANSFERRED"].includes(
      String(row.status),
    )
  )
    return "Historical tutors require an explicit inactive status (GRADUATED, OPTED_OUT, ARCHIVED or TRANSFERRED). Use the tutor workflow for current participation.";
  if (table === "Tutee" && row.status !== "INACTIVE")
    return "Historical tutees require status=INACTIVE. Use the signup or roster workflow for current participation.";
  const terminal = Object.hasOwn(terminalStates, table)
    ? terminalStates[table]
    : undefined;
  if (terminal && !terminal.values.includes(String(row[terminal.field])))
    return `Historical ${table} records require an explicit completed ${terminal.field} (${terminal.values.join(", ")}). Use the current workflow for pending work.`;
  if (table === "TutorMeeting" && timestamp(row.date) > now.getTime())
    return "Historical meetings must be in the past. Create upcoming meetings in Meetings so obligations and reminders are intentional.";
  if (
    table === "Patrol" &&
    ["createdAt", "creditAwardedAt"].some(
      (field) => row[field] != null && timestamp(row[field]) > now.getTime(),
    )
  )
    return "Historical patrol timestamps must be in the past. Submit current observations through Patrol.";
  if (
    table === "PatrolObservation" &&
    row.observedAt != null &&
    timestamp(row.observedAt) > now.getTime()
  )
    return "Historical patrol observations must be in the past. Submit current observations through Patrol.";
  if (table === "Announcement" && row.active !== false)
    return "Historical announcements require active=false. Publish current announcements through Announcements.";
  if (table === "SchoolCalendarDay") {
    const todayUtc = now.toISOString().slice(0, 10);
    if (!isValidIsoDate(row.date) || row.date >= todayUtc)
      return "Historical school calendar days must be valid dates strictly in the past. Manage current and upcoming overrides in School Calendar.";
    if (
      row.updatedAt != null &&
      (!Number.isFinite(timestamp(row.updatedAt)) ||
        timestamp(row.updatedAt) > now.getTime())
    )
      return "Historical school calendar timestamps must be in the past.";
  }
  if (table === "AcademicProfile") {
    if (
      row.confirmedAt != null &&
      (!Number.isFinite(timestamp(row.confirmedAt)) ||
        timestamp(row.confirmedAt) > now.getTime())
    )
      return "Historical academic profiles must have past confirmation timestamps. Use the academic workflow for current confirmation.";
    if (
      !["GRADUATED", "NOT_APPLICABLE"].includes(String(row.status)) &&
      row.reconfirmRequired !== true
    )
      return "Historical academic profiles require reconfirmRequired=true unless status is GRADUATED or NOT_APPLICABLE. Use the academic workflow for current standing.";
  }
  if (table === "RoomUnavailability") {
    return "Historical RoomUnavailability records must be managed in Rooms because room blocks govern live recurring scheduling.";
  }
  if (table === "PolicyAcceptance") {
    if (
      row.acceptedAt == null ||
      !Number.isFinite(timestamp(row.acceptedAt)) ||
      timestamp(row.acceptedAt) > now.getTime()
    )
      return "Historical PolicyAcceptance records require a past acceptedAt timestamp. Record current policy consent through the participation workflow.";
  }
  return null;
}
