import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import {
  parseRecordCsv,
  recordCsv,
  type TransferFile,
} from "~/lib/record-transfer";
import type { TransactionDb } from "~/server/transactions";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import type { db as appDb } from "~/server/db";
import {
  applyRecords,
  exportRecords,
  lockRecordTransferUserProfiles,
  previewTicket,
  RECORD_TABLES,
} from "~/server/record-transfer";
import type { LegacySignupDeclineSnapshot } from "~/lib/legacy-signup-decline";
import * as patrolCredit from "~/server/crew/patrol-credit";

const file = (name: string, rows: Record<string, unknown>[]): TransferFile => ({
  name: `${name}.csv`,
  text: recordCsv(Object.keys(rows[0]!), rows),
});

type ColumnMeta = {
  table: string;
  name: string;
  type: string;
  nullable: boolean;
  defaulted: boolean;
  primary: boolean;
  enumValues: string[] | null;
};

function col(
  table: string,
  name: string,
  opts: Partial<Omit<ColumnMeta, "table" | "name">> = {},
): ColumnMeta {
  return {
    table,
    name,
    type: opts.type ?? "text",
    nullable: opts.nullable ?? false,
    defaulted: opts.defaulted ?? false,
    primary: opts.primary ?? false,
    enumValues: opts.enumValues ?? null,
  };
}

const TEST_SCHEMA: ColumnMeta[] = [
  // User
  col("User", "id", { primary: true }),
  col("User", "email"),
  col("User", "name", { nullable: true }),
  // Reference / Catalog
  col("SubjectLevel", "id", { primary: true }),
  col("SubjectLevel", "name"),
  col("SubjectLevel", "active", { type: "bool", defaulted: true }),
  col("Subject", "id", { primary: true }),
  col("Subject", "name"),
  col("Subject", "active", { type: "bool", defaulted: true }),
  col("TimeSlot", "id", { primary: true }),
  col("TimeSlot", "label"),
  col("TimeSlot", "dayOfWeek", { type: "int4" }),
  col("TimeSlot", "startMin", { type: "int4" }),
  col("TimeSlot", "endMin", { type: "int4" }),
  col("TimeSlot", "active", { type: "bool", defaulted: true }),
  col("RoomAllowedSlot", "roomId", { primary: true }),
  col("RoomAllowedSlot", "slotId", { primary: true }),
  col("Term", "id", { primary: true }),
  col("Term", "schoolYear"),
  col("Term", "quarter", { enumValues: ["Q1", "Q2", "Q3", "Q4"] }),
  col("Term", "name"),
  col("Term", "active", { type: "bool", defaulted: true }),
  // Participants
  col("Tutor", "id", { primary: true }),
  col("Tutor", "englishName"),
  col("Tutor", "username", { nullable: true }),
  col("Tutor", "email", { nullable: true }),
  col("Tutor", "status", {
    defaulted: true,
    enumValues: [
      "ACTIVE",
      "PENDING",
      "GRADUATED",
      "OPTED_OUT",
      "ARCHIVED",
      "TRANSFERRED",
    ],
  }),
  col("Tutee", "id", { primary: true }),
  col("Tutee", "englishName"),
  col("Tutee", "email", { nullable: true }),
  col("Tutee", "intakeTermId", { nullable: true }),
  col("Tutee", "status", {
    defaulted: true,
    enumValues: ["PENDING", "ACTIVE", "INACTIVE"],
  }),
  col("HistoricalAcademicRecord", "id", { primary: true }),
  col("HistoricalAcademicRecord", "tuteeId", { nullable: true }),
  col("HistoricalAcademicRecord", "tutorId", { nullable: true }),
  col("HistoricalAcademicRecord", "schoolYear", { nullable: true }),
  col("HistoricalAcademicRecord", "rawGrade", { nullable: true }),
  col("HistoricalAcademicRecord", "source"),
  // Pairings / Sessions / Flags / Adjustments
  col("PairingTutee", "pairingId", { primary: true }),
  col("PairingTutee", "tuteeId", { primary: true }),
  col("Session", "id", { primary: true }),
  col("Session", "date", { type: "timestamp" }),
  col("Session", "startMin", { type: "int4" }),
  col("Session", "endMin", { type: "int4" }),
  col("Session", "durationMin", { type: "int4" }),
  col("Session", "shCount", { type: "float8" }),
  col("Session", "shFactor", { type: "int4" }),
  col("Session", "month"),
  col("Session", "schoolYear"),
  col("Session", "quarter", { enumValues: ["Q1", "Q2", "Q3", "Q4"] }),
  col("Session", "pairingId"),
  col("Session", "tutorId"),
  col("Session", "mergeGroupId", { nullable: true }),
  col("Session", "planningCohortId", { nullable: true }),
  col("SessionTutee", "sessionId", { primary: true }),
  col("SessionTutee", "tuteeId", { primary: true }),
  col("SessionTutee", "status", {
    defaulted: true,
    enumValues: ["PRESENT", "EXCUSED_ABSENT", "UNEXCUSED_ABSENT"],
  }),
  col("SessionFlag", "id", { primary: true }),
  col("SessionFlag", "sessionId"),
  col("SessionFlag", "tutorId"),
  col("SessionFlag", "expected", { type: "int4" }),
  col("SessionFlag", "observed", { type: "int4" }),
  col("SessionFlag", "state", {
    defaulted: true,
    enumValues: ["PENDING", "DISMISSED", "WARNED", "PENALIZED", "ESCALATED"],
  }),
  col("ServiceHourAdjustment", "id", { primary: true }),
  col("ServiceHourAdjustment", "tutorId"),
  col("ServiceHourAdjustment", "month"),
  col("ServiceHourAdjustment", "schoolYear"),
  col("ServiceHourAdjustment", "quarter", {
    enumValues: ["Q1", "Q2", "Q3", "Q4"],
  }),
  col("ServiceHourAdjustment", "type", { enumValues: ["PUNISHMENT", "EXTRA"] }),
  col("ServiceHourAdjustment", "amount", { type: "float8" }),
  // Meetings
  col("TutorMeeting", "id", { primary: true }),
  col("TutorMeeting", "title"),
  col("TutorMeeting", "date", { type: "timestamp" }),
  col("TutorMeeting", "termId", { nullable: true }),
  col("MeetingAttendance", "id", { primary: true }),
  col("MeetingAttendance", "meetingId"),
  col("MeetingAttendance", "tutorId"),
  col("MeetingAttendance", "status", {
    enumValues: ["PRESENT", "EXCUSED_ABSENT", "UNEXCUSED_ABSENT", "EXEMPT"],
  }),
  // Patrols
  col("Patrol", "id", { primary: true }),
  col("Patrol", "crewUserId"),
  col("Patrol", "termId", { nullable: true }),
  col("Patrol", "hours", { type: "float8", defaulted: true }),
  col("Patrol", "creditAwardedAt", { type: "timestamp", nullable: true }),
  col("Patrol", "createdAt", { type: "timestamp", defaulted: true }),
  col("PatrolObservation", "id", { primary: true }),
  col("PatrolObservation", "patrolId"),
  col("PatrolObservation", "roomId"),
  col("PatrolObservation", "headcount", {
    enumValues: ["ZERO", "ONE", "TWO", "THREE", "FOUR_PLUS"],
  }),
  col("PatrolObservation", "observedAt", { type: "timestamp", defaulted: true }),
  col("PatrolCreditWindow", "crewUserId", { primary: true }),
  col("PatrolCreditWindow", "windowStart", { type: "timestamp", primary: true }),
  col("PatrolCreditWindow", "patrolId"),
  // Student lifecycle / reviews / feedback / appeals
  col("StudentSurvey", "id", { primary: true }),
  col("StudentSurvey", "email"),
  col("StudentSurvey", "intakeTermId"),
  col("StudentSurvey", "tuteeId", { nullable: true }),
  col("StudentSurvey", "state", {
    defaulted: true,
    enumValues: ["OPEN", "RECALLED", "DISQUALIFIED", "ABORTED", "INVALID_REJECTED"],
  }),
  col("StudentSignupRevision", "id", { primary: true }),
  col("StudentSignupRevision", "surveyId"),
  col("StudentSignupRevision", "expectedVersion", { type: "int4" }),
  col("StudentSignupRevision", "version", { type: "int4" }),
  col("StudentSignupRevision", "actorUserId"),
  col("StudentSignupRevision", "inputHash"),
  col("StudentSignupRevision", "answers", { type: "jsonb" }),
  col("StudentSignupAppeal", "id", { primary: true }),
  col("StudentSignupAppeal", "surveyId"),
  col("StudentSignupAppeal", "invalidityVersion", { type: "int4" }),
  col("StudentSignupAppeal", "reason"),
  col("StudentSignupAppeal", "inputHash"),
  col("StudentSignupAppeal", "state", {
    defaulted: true,
    enumValues: ["PENDING", "ACCEPTED", "REJECTED"],
  }),
  col("StudentRequestReview", "id", { primary: true }),
  col("StudentRequestReview", "surveyId", { nullable: true }),
  col("StudentRequestReview", "legacyTuteeId", { nullable: true }),
  col("StudentRequestReview", "legacyIntakeTermId", { nullable: true }),
  col("StudentRequestReview", "pairingId", { nullable: true }),
  col("StudentRequestReview", "kind", {
    enumValues: ["STUDENT_ABORT", "SCHEDULE_CONFLICT", "SUBJECT_DROP"],
  }),
  col("StudentRequestReview", "requestedByUserId"),
  col("StudentRequestReview", "reason"),
  col("StudentRequestReview", "state", {
    defaulted: true,
    enumValues: ["PENDING", "APPROVED", "DENIED", "RECALLED", "REINSTATED"],
  }),
  col("StudentFeedback", "id", { primary: true }),
  col("StudentFeedback", "studentId"),
  col("StudentFeedback", "sessionId"),
  col("StudentFeedback", "rating", { type: "int4" }),
  col("StudentFeedback", "body"),
  col("StudentAppeal", "id", { primary: true }),
  col("StudentAppeal", "studentId"),
  col("StudentAppeal", "cardId"),
  col("StudentAppeal", "body"),
  col("StudentAppeal", "state", {
    defaulted: true,
    enumValues: ["PENDING", "UPHELD", "REJECTED"],
  }),
  col("StudentProfileOwnership", "tuteeId", { primary: true }),
  col("StudentProfileOwnership", "userId"),
  // Removal / Academic / Announcements / CrewStatus / Discipline / Policy
  col("TuteeRemovalRequest", "id", { primary: true }),
  col("TuteeRemovalRequest", "tuteeId"),
  col("TuteeRemovalRequest", "removedPeriodKey", { nullable: true }),
  col("TuteeRemovalRequest", "state", {
    defaulted: true,
    enumValues: ["PENDING", "APPROVED", "DENIED", "RECALLED", "REINSTATED"],
  }),
  col("AcademicProfile", "userId", { primary: true }),
  col("AcademicProfile", "status", {
    defaulted: true,
    enumValues: ["REPORTED", "UNKNOWN", "GRADUATED", "NOT_APPLICABLE"],
  }),
  col("AcademicProfile", "schoolYear", { nullable: true }),
  col("AcademicProfile", "reconfirmRequired", { type: "bool", defaulted: true }),
  col("AcademicConfirmation", "id", { primary: true }),
  col("AcademicConfirmation", "userId"),
  col("AcademicConfirmation", "status", {
    enumValues: ["REPORTED", "UNKNOWN", "GRADUATED", "NOT_APPLICABLE"],
  }),
  col("AcademicConfirmation", "schoolYear", { nullable: true }),
  col("AcademicConfirmation", "confirmedAt", { type: "timestamp", defaulted: true }),
  col("AcademicConfirmation", "actorId", { nullable: true }),
  col("AcademicConfirmation", "source"),
  col("Announcement", "id", { primary: true }),
  col("Announcement", "title"),
  col("Announcement", "body"),
  col("Announcement", "active", { type: "bool", defaulted: true }),
  col("Announcement", "createdById", { nullable: true }),
  col("AnnouncementAck", "announcementId", { primary: true }),
  col("AnnouncementAck", "userId", { primary: true }),
  col("AnnouncementAck", "ackedAt", { type: "timestamp", defaulted: true }),
  col("CrewStatusRequest", "id", { primary: true }),
  col("CrewStatusRequest", "userId"),
  col("CrewStatusRequest", "kind", { enumValues: ["OPT_OUT", "REENTRY"] }),
  col("CrewStatusRequest", "state", {
    defaulted: true,
    enumValues: ["PENDING", "APPROVED", "DENIED", "RECALLED"],
  }),
  col("TutorStatusRequest", "id", { primary: true }),
  col("TutorStatusRequest", "tutorId"),
  col("TutorStatusRequest", "kind", { enumValues: ["OPT_OUT", "REENTRY"] }),
  col("TutorStatusRequest", "state", {
    defaulted: true,
    enumValues: ["PENDING", "APPROVED", "DENIED", "RECALLED"],
  }),
  col("TutorStatusRequest", "reason", { nullable: true }),
  col("LegacySignupDecline", "tuteeId", { primary: true }),
  col("LegacySignupDecline", "termId"),
  col("LegacySignupDecline", "resolvedAt", {
    type: "timestamp",
    defaulted: true,
  }),
  col("LegacySignupDecline", "resolvedById"),
  col("LegacySignupDecline", "resolvedByName", { nullable: true }),
  col("LegacySignupDecline", "expectedUpdatedAt", { type: "timestamp" }),
  col("LegacySignupDecline", "intakeSnapshot", { type: "jsonb" }),
  col("DisciplinaryCard", "id", { primary: true }),
  col("DisciplinaryCard", "tuteeId"),
  col("DisciplinaryCard", "color", { enumValues: ["YELLOW", "RED"] }),
  col("DisciplinaryCard", "source", {
    defaulted: true,
    enumValues: ["TUTOR", "AUTO"],
  }),
  col("DisciplinaryCard", "reason", { nullable: true }),
  col("DisciplinaryCard", "reviewStatus", {
    defaulted: true,
    enumValues: ["PENDING", "VALID", "INVALID"],
  }),
  col("DisciplinaryCard", "reviewNote", { nullable: true }),
  col("DisciplinaryCard", "reviewedAt", { type: "timestamp", nullable: true }),
  col("DisciplinaryCard", "reviewedById", { nullable: true }),
  col("DisciplinaryCard", "issuedByTutorId", { nullable: true }),
  col("DisciplinaryCard", "sessionId", { nullable: true }),
  col("DisciplinaryCard", "excuseId", { nullable: true }),
  col("DisciplinaryCard", "createdAt", { type: "timestamp", defaulted: true }),
  col("DisciplinaryCard", "updatedAt", { type: "timestamp", defaulted: true }),
  col("PolicyAcceptance", "id", { primary: true }),
  col("PolicyAcceptance", "userId"),
  col("PolicyAcceptance", "slug"),
  col("PolicyAcceptance", "revision"),
  col("PolicyAcceptance", "snapshot", { type: "jsonb" }),
  col("PolicyAcceptance", "signature"),
  col("PolicyAcceptance", "acceptedAt", { type: "timestamp", defaulted: true }),
  col("StudentQuarterBlock", "id", { primary: true }),
  col("StudentQuarterBlock", "email"),
  col("StudentQuarterBlock", "intakeTermId"),
  col("StudentQuarterBlock", "userId", { nullable: true }),
  col("TutorApplication", "id", { primary: true }),
  col("TutorApplication", "name"),
  col("TutorApplication", "email"),
  col("TutorApplication", "status", {
    defaulted: true,
    enumValues: ["PENDING", "INTERVIEW", "ACCEPTED", "REJECTED", "RECALLED"],
  }),
  col("CrewApplication", "id", { primary: true }),
  col("CrewApplication", "name"),
  col("CrewApplication", "email"),
  col("CrewApplication", "status", {
    defaulted: true,
    enumValues: ["PENDING", "ACCEPTED", "REJECTED"],
  }),
];

type MockState = {
  users?: Record<
    string,
    {
      id: string;
      role?: string;
      email?: string;
      username?: string | null;
      mergedIntoId?: string | null;
      suspendedAt?: Date | null;
      recoveryVoidedAt?: Date | null;
      crewStatus?: string | null;
      tutorId?: string | null;
      studentId?: string | null;
      personId?: string | null;
      schoolDeparture?: { reason: string | null } | null;
      tutor?: { status: string } | null;
      student?: { status: string } | null;
    }
  >;
  accountEmails?: { email: string }[];
  retiredHistoryOwnership?: {
    sourceUserId: string;
    state: string;
    readerUserId: string | null;
  }[];
  tutorProfileOwnership?: { tutorId: string; userId: string }[];
  studentProfileOwnership?: { tuteeId: string; userId: string }[];
  terms?: Record<
    string,
    { id: string; active: boolean; schoolYear: string; quarter: string }
  >;
  tutors?: Record<
    string,
    {
      id: string;
      status: string;
      username?: string | null;
      email?: string | null;
      personId?: string | null;
    }
  >;
  tutees?: Record<
    string,
    {
      id: string;
      status: string;
      intakeTermId?: string | null;
      personId?: string | null;
    }
  >;
  pairings?: Record<
    string,
    {
      id: string;
      tutorId: string;
      termId: string;
      term: { active: boolean; schoolYear: string; quarter: string };
    }
  >;
  pairingTutees?: { pairingId: string; tuteeId: string }[];
  sessions?: Record<
    string,
    {
      id: string;
      tutorId: string;
      mergeGroupId?: string | null;
      pairing: { term: { active: boolean } };
    }
  >;
  sessionFlags?: Record<
    string,
    {
      id: string;
      sessionId: string;
      tutorId: string;
      session: { pairing: { term: { active: boolean } } };
    }
  >;
  meetings?: Record<
    string,
    { id: string; date: Date; term?: { active: boolean } | null }
  >;
  patrols?: Record<
    string,
    {
      id: string;
      crewUserId: string;
      hours?: number;
      createdAt: Date;
      creditAwardedAt: Date | null;
      term?: { active: boolean } | null;
      observations?: { observedAt: Date }[];
    }
  >;
  importedProvenance?: Set<string>;
  surveys?: Record<
    string,
    { id: string; state: string; intakeTermId: string; tuteeId: string | null }
  >;
  cards?: Record<
    string,
    {
      id: string;
      tuteeId: string;
      reviewStatus: string;
      tutee: { status: string };
      session?: { pairing: { term: { active: boolean } } } | null;
      excuse?: {
        cohort: { plan: { term: { active: boolean } } };
      } | null;
    }
  >;
  academicProfiles?: Record<
    string,
    {
      userId: string;
      schoolYear: string | null;
      status: string;
      reconfirmRequired: boolean;
    }
  >;
  announcements?: Record<string, { id: string; active: boolean }>;
  existingMatch?: (table: string, rowJson: Record<string, unknown>) => { matches: boolean }[];
  schemaColumns?: ColumnMeta[];
  exportRows?: Partial<Record<string, Record<string, unknown>[]>>;
};

function createMockTx(state: MockState = {}) {
  const events: string[] = [];
  const insertedSqlPayloads: { table: string; row: Record<string, unknown> }[] =
    [];
  const users = state.users ?? {
    HEAD: {
      id: "HEAD",
      role: "HEAD",
      email: "head@example.test",
      mergedIntoId: null,
      suspendedAt: null,
      recoveryVoidedAt: null,
      personId: "person-head",
    },
  };
  const terms = { ...(state.terms ?? {}) };
  const tutors = { ...(state.tutors ?? {}) };
  const tutees = { ...(state.tutees ?? {}) };
  const pairings = { ...(state.pairings ?? {}) };
  const pairingTutees = [...(state.pairingTutees ?? [])];
  const sessions = { ...(state.sessions ?? {}) };
  const sessionFlags = { ...(state.sessionFlags ?? {}) };
  const meetings = { ...(state.meetings ?? {}) };
  const patrols = { ...(state.patrols ?? {}) };
  const surveys = { ...(state.surveys ?? {}) };
  const cards = { ...(state.cards ?? {}) };
  const academicProfiles = { ...(state.academicProfiles ?? {}) };
  const announcements = { ...(state.announcements ?? {}) };
  const importedProvenance = new Set(state.importedProvenance ?? []);

  const sqlText = (query: unknown) => {
    if (Array.isArray(query)) return query.join("?");
    if (query && typeof query === "object" && "strings" in query) {
      return (query as { strings: string[] }).strings.join("?");
    }
    return String(query);
  };
  const sqlValues = (query: unknown, rest: unknown[]): unknown[] => {
    if (Array.isArray(query)) return rest;
    if (query && typeof query === "object" && "values" in query) {
      const candidate = (query as { values?: unknown }).values;
      if (Array.isArray(candidate)) return candidate;
    }
    return rest;
  };

  const tx = {
    $executeRaw: vi.fn(async (query: unknown, ...rest: unknown[]) => {
      const text = sqlText(query);
      const values = sqlValues(query, rest);
      if (text.includes("pg_advisory_xact_lock")) {
        events.push(`lock:${String(values[0])}`);
        return 1;
      }
      if (text.includes('INSERT INTO "UsernameNamespaceGuard"')) {
        events.push("guard:UsernameNamespaceGuard");
        return 1;
      }
      if (text.includes("INSERT INTO ")) {
        const tableMatch = /INSERT INTO "([^"]+)"/.exec(text);
        const jsonArg = values.find(
          (v) => typeof v === "string" && v.startsWith("{"),
        ) as string | undefined;
        if (tableMatch && jsonArg) {
          const tbl = tableMatch[1]!;
          const parsedRow = JSON.parse(jsonArg) as Record<string, unknown>;
          if (tbl === "DisciplinaryCard" && parsedRow.excuseId != null) {
            throw new Error(
              'insert or update on table "DisciplinaryCard" violates foreign key constraint "DisciplinaryCard_excuseId_fkey" (23503)',
            );
          }
          insertedSqlPayloads.push({
            table: tbl,
            row: parsedRow,
          });
          events.push(`insert:${tbl}`);
          // Reflect earlier-table inserts in the mock DB, matching real PostgreSQL within the tx.
          if (tbl === "Term" && typeof parsedRow.id === "string") {
            terms[parsedRow.id] = {
              id: parsedRow.id,
              active: Boolean(parsedRow.active),
              schoolYear:
                typeof parsedRow.schoolYear === "string"
                  ? parsedRow.schoolYear
                  : "",
              quarter:
                typeof parsedRow.quarter === "string"
                  ? parsedRow.quarter
                  : "Q1",
            };
          } else if (tbl === "Tutor" && typeof parsedRow.id === "string") {
            tutors[parsedRow.id] = {
              id: parsedRow.id,
              status:
                typeof parsedRow.status === "string"
                  ? parsedRow.status
                  : "ACTIVE",
              username:
                typeof parsedRow.username === "string"
                  ? parsedRow.username
                  : null,
              email:
                typeof parsedRow.email === "string" ? parsedRow.email : null,
            };
          } else if (tbl === "Tutee" && typeof parsedRow.id === "string") {
            tutees[parsedRow.id] = {
              id: parsedRow.id,
              status:
                typeof parsedRow.status === "string"
                  ? parsedRow.status
                  : "ACTIVE",
              intakeTermId:
                typeof parsedRow.intakeTermId === "string"
                  ? parsedRow.intakeTermId
                  : null,
            };
          } else if (
            tbl === "StudentSurvey" &&
            typeof parsedRow.id === "string"
          ) {
            surveys[parsedRow.id] = {
              id: parsedRow.id,
              state:
                typeof parsedRow.state === "string" ? parsedRow.state : "OPEN",
              intakeTermId:
                typeof parsedRow.intakeTermId === "string"
                  ? parsedRow.intakeTermId
                  : "",
              tuteeId:
                typeof parsedRow.tuteeId === "string"
                  ? parsedRow.tuteeId
                  : null,
            };
          } else if (
            tbl === "PairingTutee" &&
            typeof parsedRow.pairingId === "string" &&
            typeof parsedRow.tuteeId === "string"
          ) {
            pairingTutees.push({
              pairingId: parsedRow.pairingId,
              tuteeId: parsedRow.tuteeId,
            });
          }
        }
        return 1;
      }
      return 1;
    }),
    $queryRaw: vi.fn(async (query: unknown, ...rest: unknown[]) => {
      const text = sqlText(query);
      const values = sqlValues(query, rest);
      if (text.includes("FROM pg_attribute")) {
        return state.schemaColumns ?? TEST_SCHEMA;
      }
      if (text.includes("SELECT to_jsonb(records) AS row")) {
        const exportMatch =
          /FROM \(SELECT ([\s\S]+?) FROM "([^"]+)" ORDER BY/.exec(text);
        if (exportMatch) {
          const selectedCols = [
            ...new Set(
              [...exportMatch[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!),
            ),
          ];
          const tbl = exportMatch[2]!;
          const sourceRows = state.exportRows?.[tbl] ?? [];
          return sourceRows.map((sourceRow) => ({
            row: Object.fromEntries(
              selectedCols.map((name) => [name, sourceRow[name] ?? null]),
            ),
          }));
        }
        return [];
      }
      if (text.includes('FROM "User" WHERE id =') && text.includes("FOR UPDATE")) {
        events.push(`user-for-update:${String(values[0])}`);
        return users[String(values[0])] ? [{ id: String(values[0]) }] : [];
      }
      if (text.includes('FROM "User" WHERE id=') && text.includes("FOR SHARE")) {
        events.push(`user-for-share:${String(values[0])}`);
        const u = users[String(values[0])];
        return u
          ? [
              {
                role: u.role ?? "HEAD",
                suspendedAt: u.suspendedAt ?? null,
                mergedIntoId: u.mergedIntoId ?? null,
                recoveryVoidedAt: u.recoveryVoidedAt ?? null,
              },
            ]
          : [];
      }
      if (text.includes('SELECT role,"suspendedAt","mergedIntoId","recoveryVoidedAt" FROM "User"')) {
        events.push(`actor-check:${String(values[0])}`);
        const u = users[String(values[0])];
        return u
          ? [
              {
                role: u.role ?? "HEAD",
                suspendedAt: u.suspendedAt ?? null,
                mergedIntoId: u.mergedIntoId ?? null,
                recoveryVoidedAt: u.recoveryVoidedAt ?? null,
              },
            ]
          : [];
      }
      if (text.includes("FOR NO KEY UPDATE")) {
        const tbl = /FROM "([^"]+)"/.exec(text)?.[1] ?? "unknown";
        events.push(`row-no-key-update:${tbl}:${String(values[0])}`);
        return [{ id: String(values[0]) }];
      }
      if (text.includes("AS matches")) {
        const tbl = /FROM "([^"]+)" current_row/.exec(text)?.[1] ?? "";
        const jsonArg = values.find(
          (v) => typeof v === "string" && v.startsWith("{"),
        ) as string | undefined;
        const parsed = jsonArg
          ? (JSON.parse(jsonArg) as Record<string, unknown>)
          : {};
        return state.existingMatch ? state.existingMatch(tbl, parsed) : [];
      }
      if (text.includes("SELECT id FROM ")) {
        const tbl = /FROM "([^"]+)"/.exec(text)?.[1] ?? "";
        const id = String(values[0]);
        if (tbl === "User") return users[id] ? [{ id }] : [];
        if (tbl === "Term") return terms[id] ? [{ id }] : [];
        if (tbl === "Tutor") return tutors[id] ? [{ id }] : [];
        if (tbl === "Tutee") return tutees[id] ? [{ id }] : [];
        if (tbl === "Session") return sessions[id] ? [{ id }] : [];
        if (tbl === "DisciplinaryCard") return cards[id] ? [{ id }] : [];
        return [{ id }];
      }
      return [];
    }),
    user: {
      findMany: vi.fn(
        async (args?: {
          where?: {
            id?: { in?: string[] };
            mergedIntoId?: { in?: string[] };
            OR?: Array<{
              tutorId?: { in?: string[] };
              studentId?: { in?: string[] };
            }>;
          };
        }) => {
          const hydrateUser = (u: (typeof users)[string]) => ({
            ...u,
            tutor:
              u.tutor !== undefined
                ? u.tutor
                : u.tutorId && tutors[u.tutorId]
                  ? { status: tutors[u.tutorId]!.status }
                  : null,
            student:
              u.student !== undefined
                ? u.student
                : u.studentId && tutees[u.studentId]
                  ? { status: tutees[u.studentId]!.status }
                  : null,
          });
          const all = Object.values(users).map(hydrateUser);
          if (args?.where?.id?.in) {
            return all.filter((u) => args.where!.id!.in!.includes(u.id));
          }
          if (args?.where?.mergedIntoId?.in) {
            return all.filter(
              (u) =>
                u.mergedIntoId != null &&
                args.where!.mergedIntoId!.in!.includes(u.mergedIntoId),
            );
          }
          if (args?.where?.OR) {
            return all.filter((u) =>
              args.where!.OR!.some(
                (cond) =>
                  Boolean(
                    cond.tutorId?.in &&
                      u.tutorId != null &&
                      cond.tutorId.in.includes(u.tutorId),
                  ) ||
                  Boolean(
                    cond.studentId?.in &&
                      u.studentId != null &&
                      cond.studentId.in.includes(u.studentId),
                  ),
              ),
            );
          }
          return all;
        },
      ),
      findUnique: vi.fn(
        async (args: { where: { id?: string; studentId?: string } }) => {
          const withAuthDefaults = <T extends Record<string, unknown>>(
            u: T | undefined,
          ) =>
            u
              ? {
                  name: u.id,
                  username: null,
                  tutorId: null,
                  studentId: null,
                  crewStatus: null,
                  tuteeMember: false,
                  tutorAccessRevoked: false,
                  canTranslate: false,
                  mustChangePassword: false,
                  emailVerifiedAt: new Date(),
                  sessionVersion: 0,
                  historyAccessRevision: 0,
                  suspendedAt: null,
                  mergedIntoId: null,
                  recoveryVoidedAt: null,
                  ...u,
                }
              : null;
          if (args.where.id) return withAuthDefaults(users[args.where.id]);
          if (args.where.studentId) {
            return withAuthDefaults(
              Object.values(users).find(
                (u) => u.studentId === args.where.studentId,
              ),
            );
          }
          return null;
        },
      ),
      findUniqueOrThrow: vi.fn(async (args: { where: { id: string } }) => {
        const found = users[args.where.id];
        if (!found) throw new Error(`Missing user ${args.where.id}`);
        return found;
      }),
      findFirst: vi.fn(
        async (args: {
          where?: {
            username?: { equals: string };
            email?: { equals: string };
          };
        }) => {
          if (args.where?.username?.equals) {
            const target = args.where.username.equals.toLowerCase();
            return (
              Object.values(users).find(
                (u) => u.username?.toLowerCase() === target,
              ) ?? null
            );
          }
          if (args.where?.email?.equals) {
            const target = args.where.email.equals.toLowerCase();
            return (
              Object.values(users).find(
                (u) => u.email?.toLowerCase() === target,
              ) ?? null
            );
          }
          return null;
        },
      ),
      update: vi.fn(async () => ({})),
      count: vi.fn(async () => 0),
    },
    accountEmail: {
      findFirst: vi.fn(
        async (args: { where?: { email?: { equals: string } } }) => {
          const target = args.where?.email?.equals?.toLowerCase();
          return (
            (state.accountEmails ?? []).find(
              (row) => row.email.toLowerCase() === target,
            ) ?? null
          );
        },
      ),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(
        async (args?: { where?: { sourceUserId?: { in?: string[] } } }) => {
          const rows = state.retiredHistoryOwnership ?? [];
          if (args?.where?.sourceUserId?.in) {
            return rows.filter(
              (r) =>
                r.state === "ASSIGNED" &&
                r.readerUserId != null &&
                args.where!.sourceUserId!.in!.includes(r.sourceUserId),
            );
          }
          return rows;
        },
      ),
      findUnique: vi.fn(async () => null),
    },
    tutorProfileOwnership: {
      findMany: vi.fn(
        async (args?: { where?: { tutorId?: { in?: string[] } } }) => {
          const rows = state.tutorProfileOwnership ?? [];
          if (args?.where?.tutorId?.in) {
            return rows.filter((r) =>
              args.where!.tutorId!.in!.includes(r.tutorId),
            );
          }
          return rows;
        },
      ),
      findUnique: vi.fn(async () => null),
    },
    studentProfileOwnership: {
      findMany: vi.fn(
        async (args?: { where?: { tuteeId?: { in?: string[] } } }) => {
          const rows = state.studentProfileOwnership ?? [];
          if (args?.where?.tuteeId?.in) {
            return rows.filter((r) =>
              args.where!.tuteeId!.in!.includes(r.tuteeId),
            );
          }
          return rows;
        },
      ),
      findUnique: vi.fn(async () => null),
    },
    term: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        return terms[args.where.id] ?? null;
      }),
      findFirst: vi.fn(async (args?: { where?: { active?: boolean } }) => {
        if (args?.where?.active) {
          return Object.values(terms).find((t) => t.active) ?? null;
        }
        return Object.values(terms)[0] ?? null;
      }),
    },
    tutor: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        return tutors[args.where.id] ?? null;
      }),
      findUniqueOrThrow: vi.fn(async (args: { where: { id: string } }) => {
        return (
          tutors[args.where.id] ?? {
            id: args.where.id,
            personId: "person-tutor",
            user: null,
          }
        );
      }),
      findFirst: vi.fn(
        async (args: {
          where?: {
            username?: { equals: string };
            email?: { equals: string };
          };
        }) => {
          if (args.where?.username?.equals) {
            const target = args.where.username.equals.toLowerCase();
            return (
              Object.values(tutors).find(
                (t) => t.username?.toLowerCase() === target,
              ) ?? null
            );
          }
          if (args.where?.email?.equals) {
            const target = args.where.email.equals.toLowerCase();
            return (
              Object.values(tutors).find(
                (t) => t.email?.toLowerCase() === target,
              ) ?? null
            );
          }
          return null;
        },
      ),
    },
    tutee: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        return tutees[args.where.id] ?? null;
      }),
      findUniqueOrThrow: vi.fn(async (args: { where: { id: string } }) => {
        return (
          tutees[args.where.id] ?? {
            id: args.where.id,
            personId: "person-tutee",
            user: null,
          }
        );
      }),
    },
    pairing: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        return pairings[args.where.id] ?? null;
      }),
    },
    pairingTutee: {
      count: vi.fn(
        async (args?: {
          where?: {
            tuteeId?: string;
            pairing?: { term?: { active?: boolean } };
          };
        }) => {
          return pairingTutees.filter((pt) => {
            if (args?.where?.tuteeId && pt.tuteeId !== args.where.tuteeId) {
              return false;
            }
            if (args?.where?.pairing?.term?.active !== undefined) {
              const pair = pairings[pt.pairingId];
              return pair?.term.active === args.where.pairing.term.active;
            }
            return true;
          }).length;
        },
      ),
    },
    session: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        return sessions[args.where.id] ?? null;
      }),
      findMany: vi.fn(
        async (args?: {
          where?: {
            id?: { in?: string[] };
            OR?: Array<{ id?: string; mergeGroupId?: string }>;
          };
        }) => {
          if (args?.where?.OR) {
            return Object.values(sessions).filter((s) =>
              args.where!.OR!.some(
                (cond) =>
                  (cond.id != null && s.id === cond.id) ||
                  (cond.mergeGroupId != null &&
                    s.mergeGroupId === cond.mergeGroupId),
              ),
            );
          }
          const ids = args?.where?.id?.in ?? [];
          return ids
            .map((id) => sessions[id])
            .filter(Boolean)
            .map((s) => ({ mergeGroupId: s!.mergeGroupId ?? null }));
        },
      ),
    },
    sessionFlag: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        return sessionFlags[args.where.id] ?? null;
      }),
    },
    tutorMeeting: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        return meetings[args.where.id] ?? null;
      }),
    },
    tutorApplication: {
      findUnique: vi.fn(async () => null),
    },
    patrol: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        return patrols[args.where.id] ?? null;
      }),
      findUniqueOrThrow: vi.fn(async (args: { where: { id: string } }) => {
        const p = patrols[args.where.id];
        if (!p) throw new Error(`Missing patrol ${args.where.id}`);
        return p;
      }),
      findMany: vi.fn(async (args?: { where?: { id?: { in?: string[] } } }) => {
        const ids = args?.where?.id?.in ?? [];
        return ids
          .map((id) => patrols[id])
          .filter(Boolean)
          .map((p) => ({
            ...p!,
            observations: p!.observations ?? [],
          }));
      }),
    },
    patrolCreditWindow: {
      createMany: vi.fn(async () => {
        events.push("reservePatrolEvidence:createMany");
        return { count: 1 };
      }),
    },
    importedRecordProvenance: {
      createMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(
        async (args: {
          where: { entity_recordId: { entity: string; recordId: string } };
        }) => {
          const k = `${args.where.entity_recordId.entity}:${args.where.entity_recordId.recordId}`;
          return importedProvenance.has(k)
            ? { recordId: args.where.entity_recordId.recordId }
            : null;
        },
      ),
    },
    studentSurvey: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        return surveys[args.where.id] ?? null;
      }),
      count: vi.fn(
        async (args?: { where?: { tuteeId?: string } }) => {
          return Object.values(surveys).filter(
            (s) => !args?.where?.tuteeId || s.tuteeId === args.where.tuteeId,
          ).length;
        },
      ),
    },
    disciplinaryCard: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        return cards[args.where.id] ?? null;
      }),
    },
    academicProfile: {
      findUnique: vi.fn(async (args: { where: { userId: string } }) => {
        return academicProfiles[args.where.userId] ?? null;
      }),
    },
    announcement: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        return announcements[args.where.id] ?? null;
      }),
    },
    policyDocument: {
      findFirst: vi.fn(async () => null),
    },
    person: {
      create: vi.fn(async () => ({ id: "person-new" })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: "person-existing",
        mergedIntoId: null,
        primaryUserId: "HEAD",
      })),
      update: vi.fn(async () => ({})),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
  };

  return {
    tx,
    db: tx as unknown as TransactionDb,
    events,
    insertedSqlPayloads,
  };
}

function createRouterDb(
  tx: ReturnType<typeof createMockTx>["tx"],
  outerUser?: Record<string, unknown>,
) {
  let rolledBack = false;
  return {
    get rolledBack() {
      return rolledBack;
    },
    user: outerUser ?? tx.user,
    $transaction: vi.fn(
      async <T,>(fn: (inner: TransactionDb) => Promise<T>): Promise<T> => {
        rolledBack = false;
        try {
          return await fn(tx as unknown as TransactionDb);
        } catch (err) {
          rolledBack = true;
          throw err;
        }
      },
    ),
    auditLog: {
      create: vi.fn(async () => ({ id: "attempt-1" })),
    },
  };
}

function makeCaller(
  mockDb: ReturnType<typeof createRouterDb>,
  role: Session["role"] = "HEAD",
  id = "HEAD",
) {
  return createCaller({
    db: mockDb as unknown as typeof appDb,
    headers: new Headers(),
    session: {
      user: { id, name: id, email: `${id.toLowerCase()}@example.test` },
      role,
      tutorId: null,
      expires: "2099-01-01",
    },
  });
}

describe("Issue #1160: canonical lock ordering & User/patrol lock pre-acquisition", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("acquires canonical lock order for BOTH preview (with rollback) and import, including retirement chains, history readers, and patrol owners", async () => {
    const oldTs = "2024-09-01T08:00:00.000Z";
    const files: TransferFile[] = [
      file("Patrol", [
        {
          id: "p1",
          crewUserId: "z-crew-retired",
          termId: "old-term",
          hours: 0.5,
          createdAt: oldTs,
        },
      ]),
      file("AnnouncementAck", [
        { announcementId: "ann-old", userId: "b-ack-user", ackedAt: oldTs },
      ]),
      file("StudentProfileOwnership", [
        { tuteeId: "tutee-old", userId: "HEAD" },
      ]),
      file("TutorMeeting", [
        { id: "m1", title: "Past", date: oldTs, termId: "old-term" },
      ]),
      file("SessionFlag", [
        {
          id: "sf1",
          sessionId: "sess-old",
          tutorId: "tutor-old",
          expected: 2,
          observed: 1,
          state: "DISMISSED",
        },
      ]),
    ];

    for (const mode of ["preview", "import"] as const) {
      const mock = createMockTx({
        users: {
          HEAD: {
            id: "HEAD",
            role: "HEAD",
            email: "head@example.test",
            personId: "p-head",
          },
          "b-ack-user": {
            id: "b-ack-user",
            role: "TUTOR",
            email: "b@example.test",
            personId: "p-b",
          },
          "z-crew-retired": {
            id: "z-crew-retired",
            role: "CREW",
            email: "z@example.test",
            mergedIntoId: "a-survivor",
            personId: "p-z",
          },
          "a-survivor": {
            id: "a-survivor",
            role: "CREW",
            email: "a@example.test",
            mergedIntoId: null,
            personId: "p-a",
          },
          "c-history-reader": {
            id: "c-history-reader",
            role: "STUDENT",
            email: "c@example.test",
            mergedIntoId: null,
            personId: "p-c",
          },
        },
        retiredHistoryOwnership: [
          {
            sourceUserId: "z-crew-retired",
            state: "ASSIGNED",
            readerUserId: "c-history-reader",
          },
        ],
        terms: {
          "old-term": {
            id: "old-term",
            active: false,
            schoolYear: "24-25",
            quarter: "Q1",
          },
        },
        tutees: {
          "tutee-old": {
            id: "tutee-old",
            status: "INACTIVE",
            personId: "p-tutee",
          },
        },
        sessions: {
          "sess-old": {
            id: "sess-old",
            tutorId: "tutor-old",
            mergeGroupId: null,
            pairing: { term: { active: false } },
          },
        },
        announcements: {
          "ann-old": { id: "ann-old", active: false },
        },
        patrols: {
          p1: {
            id: "p1",
            crewUserId: "z-crew-retired",
            hours: 0.5,
            createdAt: new Date(oldTs),
            creditAwardedAt: new Date(oldTs),
            observations: [],
          },
        },
      });
      const lockOwnerSpy = vi.spyOn(patrolCredit, "lockPatrolCreditOwner");
      const routerDb = createRouterDb(mock.tx);
      const caller = makeCaller(routerDb, "HEAD", "HEAD");

      if (mode === "preview") {
        const res = await caller.recordTransfer.preview({ files });
        expect(res.summary.length).toBeGreaterThan(0);
        expect(routerDb.rolledBack).toBe(true);
      } else {
        const ticket = previewTicket(files, "HEAD");
        const res = await caller.recordTransfer.import({ files, ticket });
        expect(res.summary.length).toBeGreaterThan(0);
        expect(routerDb.rolledBack).toBe(false);
      }

      // Actor must NEVER take FOR SHARE (which would self-upgrade to FOR NO KEY UPDATE).
      expect(mock.events.some((e) => e.startsWith("user-for-share:"))).toBe(
        false,
      );

      // lockPatrolCreditOwner must be called for the patrol author.
      expect(lockOwnerSpy).toHaveBeenCalledWith(
        expect.anything(),
        "z-crew-retired",
        true,
      );

      // Verify strict canonical lock order:
      // program:period -> identity:username-namespace -> sorted account-profile:* ->
      // sorted User FOR UPDATE -> actor-check -> program-record-transfer -> domain fences -> reservePatrolEvidence.
      const idx = (token: string) => mock.events.indexOf(token);
      const periodIdx = idx("lock:program:period");
      const nsIdx = idx("lock:identity:username-namespace");
      const transferIdx = idx("lock:program-record-transfer");
      const meetingIdx = idx("lock:meeting-record:m1");
      const sessionIdx = idx("lock:session-flag:sess-old");
      const reserveIdx = idx("reservePatrolEvidence:createMany");

      expect(periodIdx).toBe(0);
      expect(nsIdx).toBeGreaterThan(periodIdx);

      const expectedSortedUsers = [
        "HEAD",
        "a-survivor",
        "b-ack-user",
        "c-history-reader",
        "z-crew-retired",
      ];
      const profileLockIndices = expectedSortedUsers.map((id) =>
        idx(`lock:account-profile:${id}`),
      );
      const userRowLockIndices = expectedSortedUsers.map((id) =>
        idx(`user-for-update:${id}`),
      );
      for (const i of [...profileLockIndices, ...userRowLockIndices]) {
        expect(i).toBeGreaterThan(nsIdx);
        expect(i).toBeLessThan(transferIdx);
      }
      // Strictly ascending order among initial account-profile:* locks.
      for (let i = 1; i < profileLockIndices.length; i++) {
        expect(profileLockIndices[i]!).toBeGreaterThan(profileLockIndices[i - 1]!);
      }
      // All User FOR UPDATE locks come AFTER the initial sorted account-profile:* locks and are sorted.
      for (let i = 0; i < userRowLockIndices.length; i++) {
        expect(userRowLockIndices[i]!).toBeGreaterThan(
          profileLockIndices[profileLockIndices.length - 1]!,
        );
        if (i > 0) {
          expect(userRowLockIndices[i]!).toBeGreaterThan(
            userRowLockIndices[i - 1]!,
          );
        }
      }
      // Actor authorization check runs after User FOR UPDATE and before program-record-transfer.
      const actorCheckIdx = idx("actor-check:HEAD");
      expect(actorCheckIdx).toBeGreaterThan(
        userRowLockIndices[userRowLockIndices.length - 1]!,
      );
      expect(actorCheckIdx).toBeLessThan(transferIdx);

      // Domain fences run after program-record-transfer and before patrol reservation.
      expect(meetingIdx).toBeGreaterThan(transferIdx);
      expect(sessionIdx).toBeGreaterThan(meetingIdx);
      expect(reserveIdx).toBeGreaterThan(sessionIdx);

      // No late account-profile:* or User FOR UPDATE lock after program-record-transfer!
      const afterTransfer = mock.events.slice(transferIdx + 1);
      expect(
        afterTransfer.some(
          (e) =>
            e.startsWith("lock:account-profile:") ||
            e.startsWith("user-for-update:") ||
            e === "lock:program:period",
        ),
      ).toBe(false);

      lockOwnerSpy.mockRestore();
    }
  });

  it("collects User IDs from every User-referencing table and existing PatrolObservation parent patrols", async () => {
    const oldTs = "2024-09-01T08:00:00.000Z";
    const mock = createMockTx({
      users: {
        actor: { id: "actor", role: "HEAD" },
        "u-crew-req": { id: "u-crew-req", role: "CREW" },
        "u-card-rev": { id: "u-card-rev", role: "ADMIN" },
        "u-policy": { id: "u-policy", role: "STUDENT" },
        "u-acad": { id: "u-acad", role: "STUDENT" },
        "u-ann": { id: "u-ann", role: "ADMIN" },
        "u-patrol-parent": { id: "u-patrol-parent", role: "CREW" },
      },
      patrols: {
        "existing-patrol": {
          id: "existing-patrol",
          crewUserId: "u-patrol-parent",
          createdAt: new Date(oldTs),
          creditAwardedAt: new Date(oldTs),
        },
      },
    });
    const files: TransferFile[] = [
      file("CrewStatusRequest", [
        { id: "csr1", userId: "u-crew-req", kind: "OPT_OUT", state: "APPROVED" },
      ]),
      file("DisciplinaryCard", [
        {
          id: "dc1",
          tuteeId: "t1",
          color: "YELLOW",
          reviewStatus: "VALID",
          reviewedById: "u-card-rev",
        },
      ]),
      file("PolicyAcceptance", [
        {
          id: "pa1",
          userId: "u-policy",
          slug: "tutee-policy",
          revision: "v1",
          snapshot: {},
          signature: "Sig",
          acceptedAt: oldTs,
        },
      ]),
      file("AcademicProfile", [
        {
          userId: "u-acad",
          status: "GRADUATED",
          schoolYear: "23-24",
          reconfirmRequired: true,
        },
      ]),
      file("Announcement", [
        {
          id: "a1",
          title: "Old",
          body: "Old",
          active: false,
          createdById: "u-ann",
        },
      ]),
      file("PatrolObservation", [
        {
          id: "po1",
          patrolId: "existing-patrol",
          roomId: "r1",
          headcount: "ONE",
          observedAt: oldTs,
        },
      ]),
    ];

    await lockRecordTransferUserProfiles(mock.db, files, "actor");

    const lockedProfiles = mock.events
      .filter((e) => e.startsWith("lock:account-profile:"))
      .map((e) => e.slice("lock:account-profile:".length));
    const expected = [
      "actor",
      "u-acad",
      "u-ann",
      "u-card-rev",
      "u-crew-req",
      "u-patrol-parent",
      "u-policy",
    ];
    expect(lockedProfiles.slice(0, expected.length)).toEqual(expected);

    const lockedUserRows = mock.events
      .filter((e) => e.startsWith("user-for-update:"))
      .map((e) => e.slice("user-for-update:".length));
    expect(lockedUserRows).toEqual(expected);
  });

  it("still returns FORBIDDEN inside the transaction for demoted/suspended actors even when CSV text is malformed", async () => {
    // Outer middleware still sees HEAD, while in-transaction User row is concurrently demoted.
    const mock = createMockTx({
      users: {
        HEAD: { id: "HEAD", role: "COORDINATOR", suspendedAt: null },
      },
    });
    const outerUser = {
      ...mock.tx.user,
      findUnique: vi.fn(async () => ({
        id: "HEAD",
        role: "HEAD",
        name: "HEAD",
        email: "head@example.test",
        username: "head",
        tutorId: null,
        studentId: null,
        crewStatus: null,
        tuteeMember: false,
        tutorAccessRevoked: false,
        canTranslate: false,
        mustChangePassword: false,
        emailVerifiedAt: new Date(),
        sessionVersion: 0,
        historyAccessRevision: 0,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      })),
    };
    const routerDb = createRouterDb(mock.tx, outerUser);
    const caller = makeCaller(routerDb, "HEAD", "HEAD");
    await expect(
      caller.recordTransfer.preview({
        files: [{ name: "Tutor.csv", text: '"unclosed' }],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("acquires identity:username-namespace BEFORE account-profile:* and User FOR UPDATE in direct applyRecords fallback", async () => {
    const oldTs = "2024-09-01T08:00:00.000Z";
    const mock = createMockTx({
      users: {
        "u-crew": { id: "u-crew", role: "CREW", personId: "p-crew" },
      },
      terms: {
        "past-term": {
          id: "past-term",
          active: false,
          schoolYear: "24-25",
          quarter: "Q1",
        },
      },
      patrols: {
        "p-direct": {
          id: "p-direct",
          crewUserId: "u-crew",
          hours: 0.5,
          createdAt: new Date(oldTs),
          creditAwardedAt: new Date(oldTs),
          observations: [],
        },
      },
    });
    await applyRecords(mock.db, [
      file("Patrol", [
        {
          id: "p-direct",
          crewUserId: "u-crew",
          termId: "past-term",
          hours: 0.5,
          createdAt: oldTs,
        },
      ]),
    ]);
    const periodIdx = mock.events.indexOf("lock:program:period");
    const nsIdx = mock.events.indexOf("lock:identity:username-namespace");
    const profileIdx = mock.events.indexOf("lock:account-profile:u-crew");
    const rowIdx = mock.events.indexOf("user-for-update:u-crew");
    expect(periodIdx).toBeGreaterThanOrEqual(0);
    expect(nsIdx).toBeGreaterThan(periodIdx);
    expect(profileIdx).toBeGreaterThan(nsIdx);
    expect(rowIdx).toBeGreaterThan(profileIdx);
  });

  it("acquires reserved tutor:* and tutee:* locks before session-flag:* locks", async () => {
    const oldTs = "2024-09-01T08:00:00.000Z";
    const mock = createMockTx({
      terms: {
        "past-term": {
          id: "past-term",
          active: false,
          schoolYear: "24-25",
          quarter: "Q1",
        },
      },
      pairings: {
        "p-old": {
          id: "p-old",
          tutorId: "tut-old",
          termId: "past-term",
          term: { active: false, schoolYear: "24-25", quarter: "Q1" },
        },
      },
      existingMatch: () => [{ matches: true }],
    });
    await applyRecords(
      mock.db,
      [
        file("HistoricalAcademicRecord", [
          {
            id: "legacy-tutee:s-old",
            tuteeId: "s-old",
            schoolYear: "24-25",
            rawGrade: "10",
            source: "Legacy archive",
          },
        ]),
        file("Session", [
          {
            id: "sess-old",
            pairingId: "p-old",
            tutorId: "tut-old",
            date: oldTs,
            startMin: 600,
            endMin: 660,
            durationMin: 60,
            shCount: 1,
            shFactor: 1,
            month: "2024-09",
            schoolYear: "24-25",
            quarter: "Q1",
          },
        ]),
      ],
      { prelockedUsers: true },
    );
    const tuteeLockIdx = mock.events.indexOf("lock:tutee:s-old");
    const flagLockIdx = mock.events.indexOf("lock:session-flag:sess-old");
    expect(tuteeLockIdx).toBeGreaterThanOrEqual(0);
    expect(flagLockIdx).toBeGreaterThan(tuteeLockIdx);
  });
});

describe("Issue #1159: historical lifecycle guards across all 15+ child and reference tables", () => {
  const pastTs = "2024-09-01T08:00:00.000Z";

  function liveState(): MockState {
    return {
      terms: {
        "active-term": {
          id: "active-term",
          active: true,
          schoolYear: "26-27",
          quarter: "Q1",
        },
        "past-term": {
          id: "past-term",
          active: false,
          schoolYear: "24-25",
          quarter: "Q1",
        },
      },
      tutors: {
        "active-tutor": { id: "active-tutor", status: "ACTIVE" },
        "pending-tutor": { id: "pending-tutor", status: "PENDING" },
        "past-tutor": { id: "past-tutor", status: "GRADUATED" },
      },
      tutees: {
        "active-tutee": { id: "active-tutee", status: "ACTIVE" },
        "past-tutee": { id: "past-tutee", status: "INACTIVE" },
      },
      pairings: {
        "active-pair": {
          id: "active-pair",
          tutorId: "active-tutor",
          termId: "active-term",
          term: { active: true, schoolYear: "26-27", quarter: "Q1" },
        },
        "past-pair": {
          id: "past-pair",
          tutorId: "past-tutor",
          termId: "past-term",
          term: { active: false, schoolYear: "24-25", quarter: "Q1" },
        },
      },
      sessions: {
        "active-session": {
          id: "active-session",
          tutorId: "active-tutor",
          mergeGroupId: "active-session",
          pairing: { term: { active: true } },
        },
        "native-past-session": {
          id: "native-past-session",
          tutorId: "past-tutor",
          mergeGroupId: "native-past-session",
          pairing: { term: { active: false } },
        },
        "past-session": {
          id: "past-session",
          tutorId: "past-tutor",
          pairing: { term: { active: false } },
        },
      },
      sessionFlags: {
        "live-flag": {
          id: "live-flag",
          sessionId: "active-session",
          tutorId: "active-tutor",
          session: { pairing: { term: { active: true } } },
        },
        "native-past-flag": {
          id: "native-past-flag",
          sessionId: "native-past-session",
          tutorId: "past-tutor",
          session: { pairing: { term: { active: false } } },
        },
        "imported-past-flag": {
          id: "imported-past-flag",
          sessionId: "past-session",
          tutorId: "past-tutor",
          session: { pairing: { term: { active: false } } },
        },
      },
      meetings: {
        "active-term-meeting": {
          id: "active-term-meeting",
          date: new Date(pastTs),
          term: { active: true },
        },
      },
      patrols: {
        "active-patrol": {
          id: "active-patrol",
          crewUserId: "crew1",
          createdAt: new Date(pastTs),
          creditAwardedAt: new Date(pastTs),
          term: { active: true },
        },
        "native-past-patrol": {
          id: "native-past-patrol",
          crewUserId: "crew1",
          createdAt: new Date(pastTs),
          creditAwardedAt: new Date(pastTs),
          term: { active: false },
        },
        "imported-past-patrol": {
          id: "imported-past-patrol",
          crewUserId: "crew1",
          createdAt: new Date(pastTs),
          creditAwardedAt: new Date(pastTs),
          term: { active: false },
        },
      },
      importedProvenance: new Set([
        "Patrol:imported-past-patrol",
        "Session:past-session",
        "SessionFlag:imported-past-flag",
      ]),
      surveys: {
        "open-survey": {
          id: "open-survey",
          state: "OPEN",
          intakeTermId: "past-term",
          tuteeId: "past-tutee",
        },
        "active-term-survey": {
          id: "active-term-survey",
          state: "RECALLED",
          intakeTermId: "active-term",
          tuteeId: "past-tutee",
        },
        "past-survey": {
          id: "past-survey",
          state: "RECALLED",
          intakeTermId: "past-term",
          tuteeId: "past-tutee",
        },
      },
      cards: {
        "pending-card": {
          id: "pending-card",
          tuteeId: "past-tutee",
          reviewStatus: "PENDING",
          tutee: { status: "INACTIVE" },
        },
        "active-session-card": {
          id: "active-session-card",
          tuteeId: "past-tutee",
          reviewStatus: "VALID",
          tutee: { status: "INACTIVE" },
          session: { pairing: { term: { active: true } } },
        },
        "past-card": {
          id: "past-card",
          tuteeId: "past-tutee",
          reviewStatus: "VALID",
          tutee: { status: "INACTIVE" },
          session: { pairing: { term: { active: false } } },
        },
      },
      users: {
        HEAD: { id: "HEAD", role: "HEAD", personId: "p-head" },
        crew1: { id: "crew1", role: "CREW", crewStatus: "ACTIVE", personId: "p-c1" },
        "active-student-user": {
          id: "active-student-user",
          role: "STUDENT",
          student: { status: "ACTIVE" },
          personId: "p-as",
        },
        "past-user": {
          id: "past-user",
          role: "STUDENT",
          student: { status: "INACTIVE" },
          personId: "p-pu",
        },
      },
      academicProfiles: {
        "past-user": {
          userId: "past-user",
          schoolYear: "26-27",
          status: "REPORTED",
          reconfirmRequired: false,
        },
      },
      announcements: {
        "live-ann": { id: "live-ann", active: true },
        "past-ann": { id: "past-ann", active: false },
      },
    };
  }

  it.each([
    [
      "PairingTutee with active-term Pairing",
      file("PairingTutee", [{ pairingId: "active-pair", tuteeId: "past-tutee" }]),
      /inactive term/i,
    ],
    [
      "PairingTutee with active Tutee",
      file("PairingTutee", [{ pairingId: "past-pair", tuteeId: "active-tutee" }]),
      /inactive tutee/i,
    ],
    [
      "SessionTutee with active-term Session",
      file("SessionTutee", [
        { sessionId: "active-session", tuteeId: "past-tutee", status: "PRESENT" },
      ]),
      /inactive term/i,
    ],
    [
      "SessionTutee with active Tutee",
      file("SessionTutee", [
        { sessionId: "past-session", tuteeId: "active-tutee", status: "PRESENT" },
      ]),
      /inactive tutee/i,
    ],
    [
      "SessionFlag with active-term Session",
      file("SessionFlag", [
        {
          id: "f1",
          sessionId: "active-session",
          tutorId: "active-tutor",
          expected: 2,
          observed: 1,
          state: "DISMISSED",
        },
      ]),
      /inactive term/i,
    ],
    [
      "ServiceHourAdjustment matching active term (schoolYear, quarter)",
      file("ServiceHourAdjustment", [
        {
          id: "a1",
          tutorId: "past-tutor",
          month: "2026-09",
          schoolYear: "26-27",
          quarter: "Q1",
          type: "EXTRA",
          amount: 1,
        },
      ]),
      /active term/i,
    ],
    [
      "ServiceHourAdjustment targeting active Tutor",
      file("ServiceHourAdjustment", [
        {
          id: "a2",
          tutorId: "active-tutor",
          month: "2024-09",
          schoolYear: "24-25",
          quarter: "Q1",
          type: "EXTRA",
          amount: 1,
        },
      ]),
      /inactive tutor/i,
    ],
    [
      "StudentSignupRevision for OPEN StudentSurvey",
      file("StudentSignupRevision", [
        {
          id: "rev1",
          surveyId: "open-survey",
          expectedVersion: 0,
          version: 1,
          actorUserId: "past-user",
          inputHash: "abc",
          answers: {},
        },
      ]),
      /closed \(terminal\) StudentSurvey/i,
    ],
    [
      "StudentSignupRevision for active-term StudentSurvey",
      file("StudentSignupRevision", [
        {
          id: "rev2",
          surveyId: "active-term-survey",
          expectedVersion: 0,
          version: 1,
          actorUserId: "past-user",
          inputHash: "abc",
          answers: {},
        },
      ]),
      /inactive term/i,
    ],
    [
      "StudentSignupAppeal for OPEN StudentSurvey",
      file("StudentSignupAppeal", [
        {
          id: "app1",
          surveyId: "open-survey",
          invalidityVersion: 1,
          reason: "x",
          inputHash: "h",
          state: "REJECTED",
        },
      ]),
      /closed \(terminal\) StudentSurvey/i,
    ],
    [
      "StudentRequestReview with active legacyIntakeTermId",
      file("StudentRequestReview", [
        {
          id: "rr1",
          legacyTuteeId: "past-tutee",
          legacyIntakeTermId: "active-term",
          kind: "STUDENT_ABORT",
          requestedByUserId: "past-user",
          reason: "x",
          state: "APPROVED",
        },
      ]),
      /inactive legacyIntakeTermId/i,
    ],
    [
      "StudentRequestReview with active legacyTuteeId",
      file("StudentRequestReview", [
        {
          id: "rr2",
          legacyTuteeId: "active-tutee",
          legacyIntakeTermId: "past-term",
          kind: "STUDENT_ABORT",
          requestedByUserId: "past-user",
          reason: "x",
          state: "APPROVED",
        },
      ]),
      /inactive legacyTuteeId/i,
    ],
    [
      "StudentRequestReview with active-term pairingId",
      file("StudentRequestReview", [
        {
          id: "rr3",
          surveyId: "past-survey",
          pairingId: "active-pair",
          kind: "SCHEDULE_CONFLICT",
          requestedByUserId: "past-user",
          reason: "x",
          state: "APPROVED",
        },
      ]),
      /active term/i,
    ],
    [
      "StudentFeedback for active Tutee",
      file("StudentFeedback", [
        {
          id: "fb1",
          studentId: "active-tutee",
          sessionId: "past-session",
          rating: 5,
          body: "Good",
        },
      ]),
      /inactive tutee/i,
    ],
    [
      "StudentFeedback for active-term Session",
      file("StudentFeedback", [
        {
          id: "fb2",
          studentId: "past-tutee",
          sessionId: "active-session",
          rating: 5,
          body: "Good",
        },
      ]),
      /inactive term/i,
    ],
    [
      "StudentAppeal for active Tutee",
      file("StudentAppeal", [
        {
          id: "sa1",
          studentId: "active-tutee",
          cardId: "past-card",
          body: "Appeal",
          state: "REJECTED",
        },
      ]),
      /inactive tutee/i,
    ],
    [
      "StudentAppeal for PENDING DisciplinaryCard",
      file("StudentAppeal", [
        {
          id: "sa2",
          studentId: "past-tutee",
          cardId: "pending-card",
          body: "Appeal",
          state: "REJECTED",
        },
      ]),
      /reviewed disciplinary card/i,
    ],
    [
      "StudentAppeal for card tied to active-term Session",
      file("StudentAppeal", [
        {
          id: "sa3",
          studentId: "past-tutee",
          cardId: "active-session-card",
          body: "Appeal",
          state: "REJECTED",
        },
      ]),
      /active term/i,
    ],
    [
      "Patrol with active termId",
      file("Patrol", [
        {
          id: "p-active",
          crewUserId: "crew1",
          termId: "active-term",
          hours: 0.5,
          createdAt: pastTs,
        },
      ]),
      /active term/i,
    ],
    [
      "Patrol with recent createdAt inside 20-min cooldown",
      file("Patrol", [
        {
          id: "p-recent",
          crewUserId: "crew1",
          termId: "past-term",
          hours: 0.5,
          createdAt: new Date().toISOString(),
        },
      ]),
      /20-minute patrol credit cooldown/i,
    ],
    [
      "PatrolObservation attached to live native Patrol",
      file("PatrolObservation", [
        {
          id: "po-native",
          patrolId: "native-past-patrol",
          roomId: "r1",
          headcount: "ONE",
          observedAt: pastTs,
        },
      ]),
      /live native patrol/i,
    ],
    [
      "PatrolCreditWindow attached to active-term Patrol",
      file("PatrolCreditWindow", [
        {
          crewUserId: "crew1",
          patrolId: "active-patrol",
          windowStart: pastTs,
        },
      ]),
      /inactive term/i,
    ],
    [
      "RoomAllowedSlot outright rejection",
      file("RoomAllowedSlot", [{ roomId: "r1", slotId: "s1" }]),
      /RoomAllowedSlot.*managed in Rooms/i,
    ],
    [
      "TimeSlot with active=true",
      file("TimeSlot", [
        {
          id: "ts1",
          label: "Mon",
          dayOfWeek: 1,
          startMin: 600,
          endMin: 660,
          active: true,
        },
      ]),
      /TimeSlot records require active=false/i,
    ],
    [
      "TimeSlot with omitted active (defaults true)",
      file("TimeSlot", [
        { id: "ts2", label: "Mon", dayOfWeek: 1, startMin: 600, endMin: 660 },
      ]),
      /TimeSlot records require active=false/i,
    ],
    [
      "Subject with active=true",
      file("Subject", [{ id: "sub1", name: "Math", active: true }]),
      /Subject records require active=false/i,
    ],
    [
      "SubjectLevel with omitted active",
      file("SubjectLevel", [{ id: "lvl1", name: "AP" }]),
      /SubjectLevel records require active=false/i,
    ],
    [
      "TuteeRemovalRequest targeting active Tutee",
      file("TuteeRemovalRequest", [
        {
          id: "trr1",
          tuteeId: "active-tutee",
          removedPeriodKey: "24-25 Q1",
          state: "APPROVED",
        },
      ]),
      /inactive tutee/i,
    ],
    [
      "TuteeRemovalRequest targeting active term period key",
      file("TuteeRemovalRequest", [
        {
          id: "trr2",
          tuteeId: "past-tutee",
          removedPeriodKey: "26-27 Q1",
          state: "APPROVED",
        },
      ]),
      /active term's period/i,
    ],
    [
      "AcademicConfirmation targeting active schoolYear",
      file("AcademicConfirmation", [
        {
          id: "ac1",
          userId: "past-user",
          status: "REPORTED",
          schoolYear: "26-27",
          confirmedAt: pastTs,
          source: "ARCHIVE",
        },
      ]),
      /active school year/i,
    ],
    [
      "AcademicConfirmation targeting active-year parent AcademicProfile",
      file("AcademicConfirmation", [
        {
          id: "ac2",
          userId: "past-user",
          status: "REPORTED",
          schoolYear: "24-25",
          confirmedAt: pastTs,
          source: "ARCHIVE",
        },
      ]),
      /academic profile outside the active school year/i,
    ],
    [
      "AcademicConfirmation targeting active participant User",
      file("AcademicConfirmation", [
        {
          id: "ac3",
          userId: "active-student-user",
          status: "REPORTED",
          schoolYear: "24-25",
          confirmedAt: pastTs,
          source: "ARCHIVE",
        },
      ]),
      /inactive, departed, or retired account/i,
    ],
    [
      "AnnouncementAck targeting active Announcement",
      file("AnnouncementAck", [
        { announcementId: "live-ann", userId: "past-user", ackedAt: pastTs },
      ]),
      /inactive announcement/i,
    ],
    [
      "Tutee referencing active intakeTermId",
      file("Tutee", [
        {
          id: "t-active-term",
          englishName: "Learner",
          status: "INACTIVE",
          intakeTermId: "active-term",
        },
      ]),
      /inactive intake term/i,
    ],
    [
      "TutorMeeting referencing active termId",
      file("TutorMeeting", [
        { id: "m-active", title: "M", date: pastTs, termId: "active-term" },
      ]),
      /active term/i,
    ],
    [
      "MeetingAttendance on active-term past meeting",
      file("MeetingAttendance", [
        {
          id: "ma-active",
          meetingId: "active-term-meeting",
          tutorId: "past-tutor",
          status: "PRESENT",
        },
      ]),
      /past meeting in an inactive term/i,
    ],
    [
      "StudentProfileOwnership targeting unlinked active Tutee",
      file("StudentProfileOwnership", [
        { tuteeId: "active-tutee", userId: "past-user" },
      ]),
      /inactive tutee/i,
    ],
    [
      "Session with 00:00–00:00 window and held shFactor >= 2",
      file("Session", [
        {
          id: "invalid-zero-held",
          date: pastTs,
          startMin: 0,
          endMin: 0,
          durationMin: 0,
          shCount: 2,
          shFactor: 2,
          month: "2024-09",
          schoolYear: "24-25",
          quarter: "Q1",
          pairingId: "past-pair",
          tutorId: "past-tutor",
        },
      ]),
      /Times must satisfy 0 <= startMin < endMin <= 1440/i,
    ],
    [
      "Session sharing mergeGroupId with an active-term session",
      file("Session", [
        {
          id: "spoofed-sibling",
          date: pastTs,
          startMin: 600,
          endMin: 630,
          durationMin: 30,
          shCount: 0,
          shFactor: 1,
          month: "2024-09",
          schoolYear: "24-25",
          quarter: "Q1",
          pairingId: "past-pair",
          tutorId: "past-tutor",
          mergeGroupId: "active-session",
        },
      ]),
      /mergeGroupId.*active term/i,
    ],
    [
      "Session sharing mergeGroupId with a native past-term session",
      file("Session", [
        {
          id: "spoofed-native-sibling",
          date: pastTs,
          startMin: 600,
          endMin: 630,
          durationMin: 30,
          shCount: 0,
          shFactor: 1,
          month: "2024-09",
          schoolYear: "24-25",
          quarter: "Q1",
          pairingId: "past-pair",
          tutorId: "past-tutor",
          mergeGroupId: "native-past-session",
        },
      ]),
      /mergeGroupId.*native session/i,
    ],
    [
      "ServiceHourAdjustment flag:<id> targeting an active-term SessionFlag",
      file("ServiceHourAdjustment", [
        {
          id: "flag:live-flag",
          tutorId: "past-tutor",
          month: "2024-09",
          schoolYear: "24-25",
          quarter: "Q1",
          type: "PUNISHMENT",
          amount: 1,
        },
      ]),
      /session flag in an active term/i,
    ],
    [
      "ServiceHourAdjustment flag:<id> targeting a native past-term SessionFlag",
      file("ServiceHourAdjustment", [
        {
          id: "flag:native-past-flag",
          tutorId: "past-tutor",
          month: "2024-09",
          schoolYear: "24-25",
          quarter: "Q1",
          type: "PUNISHMENT",
          amount: 1,
        },
      ]),
      /live native session flag/i,
    ],
  ] as const)("rejects %s", async (_label, csvFile, expectedError) => {
    const mock = createMockTx(liveState());
    await expect(
      applyRecords(mock.db, [csvFile], { prelockedUsers: true }),
    ).rejects.toThrow(expectedError);
    expect(mock.insertedSqlPayloads).toHaveLength(0);
  });

  it("allows identical re-imports of existing active native rows to skip cleanly", async () => {
    const mock = createMockTx({
      ...liveState(),
      existingMatch: () => [{ matches: true }],
    });
    const summary = await applyRecords(
      mock.db,
      [
        file("TimeSlot", [
          {
            id: "live-slot",
            label: "Mon",
            dayOfWeek: 1,
            startMin: 600,
            endMin: 660,
            active: true,
          },
        ]),
        file("RoomAllowedSlot", [{ roomId: "r1", slotId: "live-slot" }]),
        file("PairingTutee", [
          { pairingId: "active-pair", tuteeId: "active-tutee" },
        ]),
        file("AnnouncementAck", [
          {
            announcementId: "live-ann",
            userId: "active-student-user",
            ackedAt: new Date().toISOString(),
          },
        ]),
      ],
      { prelockedUsers: true },
    );
    expect(summary.every((s) => s.created === 0 && s.skipped === 1)).toBe(true);
    expect(mock.insertedSqlPayloads).toHaveLength(0);
  });

  it("accepts historical child rows when parents are inactive/terminal and Patrol parent has imported provenance", async () => {
    const mock = createMockTx(liveState());
    const summary = await applyRecords(
      mock.db,
      [
        file("TimeSlot", [
          {
            id: "old-slot",
            label: "Old Mon",
            dayOfWeek: 1,
            startMin: 600,
            endMin: 660,
            active: false,
          },
        ]),
        file("SubjectLevel", [{ id: "old-lvl", name: "Old AP", active: false }]),
        file("Subject", [{ id: "old-sub", name: "Old Math", active: false }]),
        file("PairingTutee", [
          { pairingId: "past-pair", tuteeId: "past-tutee" },
        ]),
        file("SessionTutee", [
          { sessionId: "past-session", tuteeId: "past-tutee", status: "PRESENT" },
        ]),
        file("PatrolObservation", [
          {
            id: "po-ok",
            patrolId: "imported-past-patrol",
            roomId: "r1",
            headcount: "ONE",
            observedAt: pastTs,
          },
        ]),
        file("AnnouncementAck", [
          { announcementId: "past-ann", userId: "past-user", ackedAt: pastTs },
        ]),
        file("Session", [
          {
            id: "hist-merged-sibling",
            date: pastTs,
            startMin: 600,
            endMin: 630,
            durationMin: 30,
            shCount: 0,
            shFactor: 1,
            month: "2024-09",
            schoolYear: "24-25",
            quarter: "Q1",
            pairingId: "past-pair",
            tutorId: "past-tutor",
            mergeGroupId: "past-session",
          },
        ]),
        file("ServiceHourAdjustment", [
          {
            id: "flag:imported-past-flag",
            tutorId: "past-tutor",
            month: "2024-09",
            schoolYear: "24-25",
            quarter: "Q1",
            type: "PUNISHMENT",
            amount: 0.5,
          },
        ]),
      ],
      { prelockedUsers: true },
    );
    expect(summary.every((s) => s.created === 1 && s.skipped === 0)).toBe(true);
    expect(RECORD_TABLES.length).toBeGreaterThanOrEqual(50);
  });
});

describe("Issue #1161: Tutor.csv username validation and email normalization", () => {
  it.each([
    ["empty string", ""],
    ["whitespace only", "   "],
    ["leading/trailing whitespace", " alice "],
    ["uppercase letters", "AliceSmith"],
    ["punctuation underscore", "alice_smith"],
    ["punctuation dot", "alice.smith"],
    ["over 64 characters", "a".repeat(65)],
  ])("rejects malformed Tutor.username (%s)", async (_label, badUsername) => {
    const mock = createMockTx({});
    await expect(
      applyRecords(
        mock.db,
        [
          file("Tutor", [
            {
              id: "t-bad-user",
              englishName: "Old Tutor",
              username: badUsername,
              status: "GRADUATED",
            },
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/1 to 64 lowercase ASCII letters or digits/);
    expect(mock.insertedSqlPayloads).toHaveLength(0);
  });

  it("validates uniqueness for canonical lowercase Tutor.username and retains canonicalUsername result", async () => {
    const takenMock = createMockTx({
      users: {
        ADMIN: { id: "ADMIN", role: "ADMIN", username: "takenhandle" },
      },
    });
    await expect(
      applyRecords(
        takenMock.db,
        [
          file("Tutor", [
            {
              id: "t-dup",
              englishName: "Old Tutor",
              username: "takenhandle",
              status: "ARCHIVED",
            },
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/username belongs/);

    const okMock = createMockTx({});
    await applyRecords(
      okMock.db,
      [
        file("Tutor", [
          {
            id: "t-ok",
            englishName: "Old Tutor",
            username: "alicesmith26",
            email: "  Alice.Smith@Example.TEST  ",
            status: "GRADUATED",
          },
        ]),
      ],
      { prelockedUsers: true },
    );
    expect(okMock.insertedSqlPayloads).toHaveLength(1);
    expect(okMock.insertedSqlPayloads[0]!.row).toMatchObject({
      id: "t-ok",
      username: "alicesmith26",
      email: "alice.smith@example.test",
    });
  });

  it.each([
    ["blank email", ""],
    ["whitespace email", "   "],
    ["malformed email", "not-an-email"],
    ["missing domain", "alice@"],
  ])("rejects invalid Tutor.email (%s)", async (_label, badEmail) => {
    const mock = createMockTx({});
    await expect(
      applyRecords(
        mock.db,
        [
          file("Tutor", [
            {
              id: "t-bad-email",
              englishName: "Old Tutor",
              email: badEmail,
              status: "GRADUATED",
            },
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/valid email address/i);
    expect(mock.insertedSqlPayloads).toHaveLength(0);
  });

  it("normalizes email BEFORE duplicate checks against User, AccountEmail, and Tutor, and also normalizes other email CSV tables", async () => {
    const userDup = createMockTx({
      users: {
        u1: { id: "u1", role: "TUTOR", email: "alice@example.test" },
      },
    });
    await expect(
      applyRecords(
        userDup.db,
        [
          file("Tutor", [
            {
              id: "t1",
              englishName: "Old Tutor",
              email: "  ALICE@EXAMPLE.TEST ",
              status: "GRADUATED",
            },
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/belongs to an account/i);

    const secondaryDup = createMockTx({
      accountEmails: [{ email: "alias@example.test" }],
    });
    await expect(
      applyRecords(
        secondaryDup.db,
        [
          file("Tutor", [
            {
              id: "t2",
              englishName: "Old Tutor",
              email: "  ALIAS@Example.test ",
              status: "GRADUATED",
            },
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/belongs to an account/i);

    const tutorDup = createMockTx({
      tutors: {
        existing: {
          id: "existing",
          status: "GRADUATED",
          email: "other@example.test",
        },
      },
    });
    await expect(
      applyRecords(
        tutorDup.db,
        [
          file("Tutor", [
            {
              id: "t3",
              englishName: "Old Tutor",
              email: "  OTHER@Example.test ",
              status: "GRADUATED",
            },
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/unique value/i);

    // Other email-bearing CSV tables also normalize and reject invalid emails.
    const tuteeMock = createMockTx({});
    await applyRecords(
      tuteeMock.db,
      [
        file("Tutee", [
          {
            id: "s1",
            englishName: "Past Learner",
            email: "  Learner@Example.TEST ",
            status: "INACTIVE",
          },
        ]),
      ],
      { prelockedUsers: true },
    );
    expect(tuteeMock.insertedSqlPayloads[0]!.row.email).toBe(
      "learner@example.test",
    );

    const badTuteeMock = createMockTx({});
    await expect(
      applyRecords(
        badTuteeMock.db,
        [
          file("Tutee", [
            {
              id: "s2",
              englishName: "Past Learner",
              email: "   ",
              status: "INACTIVE",
            },
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/valid email address/i);
  });

  it("keeps retrying an unnormalized Tutor.csv idempotent after first-import email normalization", async () => {
    const mock = createMockTx({
      existingMatch: (_table, row) => [
        { matches: row.email === "alice@example.test" },
      ],
    });
    const summary = await applyRecords(
      mock.db,
      [
        file("Tutor", [
          {
            id: "t-retry",
            englishName: "Old Tutor",
            email: "  Alice@Example.TEST  ",
            status: "GRADUATED",
          },
        ]),
      ],
      { prelockedUsers: true },
    );
    expect(summary).toEqual([{ table: "Tutor", created: 0, skipped: 1 }]);
    expect(mock.insertedSqlPayloads).toHaveLength(0);
  });
});

describe("Issue #1311: historical target boundary guards for LegacySignupDecline, TutorStatusRequest, CrewStatusRequest, and HistoricalAcademicRecord", () => {
  const pastTs = "2024-09-01T08:00:00.000Z";

  function makeDeclineSnapshot(
    tuteeId: string,
    termId: string,
  ): LegacySignupDeclineSnapshot {
    return {
      schemaVersion: 1,
      source: {
        id: tuteeId,
        englishName: "Legacy Learner",
        firstName: null,
        lastName: null,
        preferredName: null,
        legacyName: null,
        alternativeNames: null,
        email: "legacy@example.test",
        phone: null,
        preferredContact: null,
        notes: null,
        gradeLevel: "10",
        academicallyGraduated: false,
        signupSource: "UNKNOWN",
        intakeTermId: null,
        signupSubmittedAt: null,
        createdAt: pastTs,
        status: "PENDING",
        firstChoice: null,
        secondChoice: null,
        signedRulebook: false,
        signatureName: null,
        signedAt: null,
      },
      decisionPeriod: {
        id: termId,
        name: "24-25 Q1",
        schoolYear: "24-25",
        quarter: "Q1",
      },
      availability: [],
      ownership: {
        userId: null,
        retainedOwnerId: null,
        personId: null,
        historyIdentityRevision: 0,
      },
      pairings: [],
    };
  }

  function makeDeclineRow(tuteeId: string, termId: string) {
    return {
      tuteeId,
      termId,
      resolvedAt: pastTs,
      resolvedById: "former-reviewer",
      resolvedByName: "Former Reviewer",
      expectedUpdatedAt: pastTs,
      intakeSnapshot: makeDeclineSnapshot(tuteeId, termId),
    };
  }

  function boundaryState(): MockState {
    return {
      terms: {
        "active-term": {
          id: "active-term",
          active: true,
          schoolYear: "26-27",
          quarter: "Q1",
        },
        "past-term": {
          id: "past-term",
          active: false,
          schoolYear: "24-25",
          quarter: "Q1",
        },
      },
      tutors: {
        "active-tutor": { id: "active-tutor", status: "ACTIVE" },
        "pending-tutor": { id: "pending-tutor", status: "PENDING" },
        "graduated-tutor": { id: "graduated-tutor", status: "GRADUATED" },
        "opted-out-tutor": { id: "opted-out-tutor", status: "OPTED_OUT" },
        "archived-tutor": { id: "archived-tutor", status: "ARCHIVED" },
        "transferred-tutor": { id: "transferred-tutor", status: "TRANSFERRED" },
        "archived-tutor-live-owner": {
          id: "archived-tutor-live-owner",
          status: "ARCHIVED",
        },
        "archived-tutor-retained-live": {
          id: "archived-tutor-retained-live",
          status: "ARCHIVED",
        },
        "archived-tutor-inactive-owner": {
          id: "archived-tutor-inactive-owner",
          status: "ARCHIVED",
        },
      },
      tutees: {
        "active-tutee": { id: "active-tutee", status: "ACTIVE" },
        "pending-tutee": { id: "pending-tutee", status: "PENDING" },
        "past-tutee": {
          id: "past-tutee",
          status: "INACTIVE",
          intakeTermId: "past-term",
        },
        "past-tutee-active-intake": {
          id: "past-tutee-active-intake",
          status: "INACTIVE",
          intakeTermId: "active-term",
        },
        "past-tutee-with-survey": {
          id: "past-tutee-with-survey",
          status: "INACTIVE",
          intakeTermId: "past-term",
        },
        "past-tutee-with-active-pairing": {
          id: "past-tutee-with-active-pairing",
          status: "INACTIVE",
          intakeTermId: "past-term",
        },
        "past-tutee-live-owner": {
          id: "past-tutee-live-owner",
          status: "INACTIVE",
          intakeTermId: "past-term",
        },
        "past-tutee-retained-live": {
          id: "past-tutee-retained-live",
          status: "INACTIVE",
          intakeTermId: "past-term",
        },
        "past-tutee-inactive-owner": {
          id: "past-tutee-inactive-owner",
          status: "INACTIVE",
          intakeTermId: "past-term",
        },
      },
      pairings: {
        "active-pair": {
          id: "active-pair",
          tutorId: "active-tutor",
          termId: "active-term",
          term: { active: true, schoolYear: "26-27", quarter: "Q1" },
        },
      },
      pairingTutees: [
        { pairingId: "active-pair", tuteeId: "past-tutee-with-active-pairing" },
      ],
      surveys: {
        "past-survey": {
          id: "past-survey",
          state: "RECALLED",
          intakeTermId: "past-term",
          tuteeId: "past-tutee-with-survey",
        },
      },
      users: {
        HEAD: { id: "HEAD", role: "HEAD", personId: "p-head" },
        "active-crew": {
          id: "active-crew",
          role: "CREW",
          crewStatus: "ACTIVE",
          personId: "p-ac",
        },
        "suspended-active-crew": {
          id: "suspended-active-crew",
          role: "CREW",
          crewStatus: "ACTIVE",
          suspendedAt: new Date(pastTs),
          personId: "p-sac",
        },
        "opted-out-crew": {
          id: "opted-out-crew",
          role: "CREW",
          crewStatus: "OPTED_OUT",
          personId: "p-ooc",
        },
        "inactive-crew": {
          id: "inactive-crew",
          role: "CREW",
          crewStatus: "INACTIVE",
          personId: "p-ic",
        },
        "non-crew-user": {
          id: "non-crew-user",
          role: "STUDENT",
          crewStatus: null,
          personId: "p-nc",
        },
        "merged-crew": {
          id: "merged-crew",
          role: "CREW",
          crewStatus: "ACTIVE",
          mergedIntoId: "opted-out-crew",
          personId: "p-mc",
        },
        "voided-crew": {
          id: "voided-crew",
          role: "CREW",
          crewStatus: "ACTIVE",
          recoveryVoidedAt: new Date(pastTs),
          personId: "p-vc",
        },
        "departed-crew": {
          id: "departed-crew",
          role: "CREW",
          crewStatus: "ACTIVE",
          schoolDeparture: { reason: "GRADUATED" },
          personId: "p-dc",
        },
        "live-dual-tutor-owner": {
          id: "live-dual-tutor-owner",
          role: "TUTOR",
          tutorId: "archived-tutor-live-owner",
          crewStatus: "ACTIVE",
          personId: "p-ldto",
        },
        "live-dual-tutee-owner": {
          id: "live-dual-tutee-owner",
          role: "TUTOR",
          tutorId: "active-tutor",
          studentId: "past-tutee-live-owner",
          personId: "p-ldso",
        },
        "inactive-dual-owner": {
          id: "inactive-dual-owner",
          role: "STUDENT",
          tutorId: "archived-tutor-inactive-owner",
          studentId: "past-tutee-inactive-owner",
          crewStatus: null,
          personId: "p-ido",
        },
      },
      tutorProfileOwnership: [
        {
          tutorId: "archived-tutor-retained-live",
          userId: "active-crew",
        },
      ],
      studentProfileOwnership: [
        {
          tuteeId: "past-tutee-retained-live",
          userId: "active-crew",
        },
      ],
      academicProfiles: {
        // An inactive participant's linked user may still carry an active-year profile;
        // HistoricalAcademicRecord must not conflate that with AcademicConfirmation.
        "inactive-dual-owner": {
          userId: "inactive-dual-owner",
          schoolYear: "26-27",
          status: "REPORTED",
          reconfirmRequired: false,
        },
      },
    };
  }

  it.each([
    [
      "LegacySignupDecline targeting ACTIVE tutee",
      file("LegacySignupDecline", [makeDeclineRow("active-tutee", "past-term")]),
      /inactive legacy profile/i,
    ],
    [
      "LegacySignupDecline targeting PENDING tutee",
      file("LegacySignupDecline", [makeDeclineRow("pending-tutee", "past-term")]),
      /inactive legacy profile/i,
    ],
    [
      "LegacySignupDecline targeting missing tutee",
      file("LegacySignupDecline", [makeDeclineRow("missing-tutee", "past-term")]),
      /inactive legacy profile/i,
    ],
    [
      "LegacySignupDecline targeting active term",
      file("LegacySignupDecline", [makeDeclineRow("past-tutee", "active-term")]),
      /inactive decision term/i,
    ],
    [
      "LegacySignupDecline targeting missing term",
      file("LegacySignupDecline", [makeDeclineRow("past-tutee", "missing-term")]),
      /inactive decision term/i,
    ],
    [
      "LegacySignupDecline targeting INACTIVE tutee with active intakeTermId",
      file("LegacySignupDecline", [
        makeDeclineRow("past-tutee-active-intake", "past-term"),
      ]),
      /inactive legacy profile/i,
    ],
    [
      "LegacySignupDecline targeting INACTIVE tutee with survey",
      file("LegacySignupDecline", [
        makeDeclineRow("past-tutee-with-survey", "past-term"),
      ]),
      /inactive legacy profile/i,
    ],
    [
      "LegacySignupDecline targeting INACTIVE tutee with active-term pairing",
      file("LegacySignupDecline", [
        makeDeclineRow("past-tutee-with-active-pairing", "past-term"),
      ]),
      /no active assignments/i,
    ],
    [
      "TutorStatusRequest targeting ACTIVE tutor",
      file("TutorStatusRequest", [
        {
          id: "tsr-active",
          tutorId: "active-tutor",
          kind: "OPT_OUT",
          state: "APPROVED",
        },
      ]),
      /inactive tutor/i,
    ],
    [
      "TutorStatusRequest targeting PENDING tutor",
      file("TutorStatusRequest", [
        {
          id: "tsr-pending",
          tutorId: "pending-tutor",
          kind: "REENTRY",
          state: "DENIED",
        },
      ]),
      /inactive tutor/i,
    ],
    [
      "CrewStatusRequest targeting live ACTIVE crew user",
      file("CrewStatusRequest", [
        {
          id: "csr-active",
          userId: "active-crew",
          kind: "OPT_OUT",
          state: "APPROVED",
        },
      ]),
      /inactive, departed, or retired crew member/i,
    ],
    [
      "CrewStatusRequest targeting suspended live ACTIVE crew user",
      file("CrewStatusRequest", [
        {
          id: "csr-suspended-active",
          userId: "suspended-active-crew",
          kind: "OPT_OUT",
          state: "DENIED",
        },
      ]),
      /inactive, departed, or retired crew member/i,
    ],
    [
      "HistoricalAcademicRecord targeting ACTIVE tutor",
      file("HistoricalAcademicRecord", [
        {
          id: "har-active-tutor",
          tutorId: "active-tutor",
          schoolYear: "24-25",
          rawGrade: "10",
          source: "Archive",
        },
      ]),
      /inactive tutor/i,
    ],
    [
      "HistoricalAcademicRecord targeting PENDING tutor",
      file("HistoricalAcademicRecord", [
        {
          id: "har-pending-tutor",
          tutorId: "pending-tutor",
          schoolYear: "24-25",
          rawGrade: "10",
          source: "Archive",
        },
      ]),
      /inactive tutor/i,
    ],
    [
      "HistoricalAcademicRecord targeting ACTIVE tutee",
      file("HistoricalAcademicRecord", [
        {
          id: "har-active-tutee",
          tuteeId: "active-tutee",
          schoolYear: "24-25",
          rawGrade: "10",
          source: "Archive",
        },
      ]),
      /inactive tutee/i,
    ],
    [
      "HistoricalAcademicRecord targeting PENDING tutee",
      file("HistoricalAcademicRecord", [
        {
          id: "har-pending-tutee",
          tuteeId: "pending-tutee",
          schoolYear: "24-25",
          rawGrade: "10",
          source: "Archive",
        },
      ]),
      /inactive tutee/i,
    ],
    [
      "HistoricalAcademicRecord targeting INACTIVE tutee with active intakeTermId",
      file("HistoricalAcademicRecord", [
        {
          id: "har-active-intake-tutee",
          tuteeId: "past-tutee-active-intake",
          schoolYear: "24-25",
          rawGrade: "10",
          source: "Archive",
        },
      ]),
      /inactive intake term/i,
    ],
    [
      "HistoricalAcademicRecord targeting active term schoolYear (accountless inactive tutor)",
      file("HistoricalAcademicRecord", [
        {
          id: "har-active-year-tutor",
          tutorId: "graduated-tutor",
          schoolYear: "26-27",
          rawGrade: "12",
          source: "Archive",
        },
      ]),
      /active school year/i,
    ],
    [
      "HistoricalAcademicRecord targeting active term schoolYear (accountless inactive tutee)",
      file("HistoricalAcademicRecord", [
        {
          id: "har-active-year-tutee",
          tuteeId: "past-tutee",
          schoolYear: "26-27",
          rawGrade: "11",
          source: "Archive",
        },
      ]),
      /active school year/i,
    ],
    [
      "HistoricalAcademicRecord targeting inactive tutor linked to live active crew user",
      file("HistoricalAcademicRecord", [
        {
          id: "har-live-tutor-owner",
          tutorId: "archived-tutor-live-owner",
          schoolYear: "24-25",
          rawGrade: "10",
          source: "Archive",
        },
      ]),
      /inactive, departed, or retired account/i,
    ],
    [
      "HistoricalAcademicRecord targeting inactive tutee linked to live active tutor user",
      file("HistoricalAcademicRecord", [
        {
          id: "har-live-tutee-owner",
          tuteeId: "past-tutee-live-owner",
          schoolYear: "24-25",
          rawGrade: "9",
          source: "Archive",
        },
      ]),
      /inactive, departed, or retired account/i,
    ],
    [
      "HistoricalAcademicRecord targeting inactive tutor with retained ownership by active crew user",
      file("HistoricalAcademicRecord", [
        {
          id: "har-retained-tutor-owner",
          tutorId: "archived-tutor-retained-live",
          schoolYear: "24-25",
          rawGrade: "10",
          source: "Archive",
        },
      ]),
      /inactive, departed, or retired account/i,
    ],
    [
      "HistoricalAcademicRecord targeting inactive tutee with retained ownership by active crew user",
      file("HistoricalAcademicRecord", [
        {
          id: "har-retained-tutee-owner",
          tuteeId: "past-tutee-retained-live",
          schoolYear: "24-25",
          rawGrade: "9",
          source: "Archive",
        },
      ]),
      /inactive, departed, or retired account/i,
    ],
  ] as const)("rejects %s", async (_label, csvFile, expectedError) => {
    const mock = createMockTx(boundaryState());
    await expect(
      applyRecords(mock.db, [csvFile], { prelockedUsers: true }),
    ).rejects.toThrow(expectedError);
    expect(mock.insertedSqlPayloads).toHaveLength(0);
  });

  it("rejects HistoricalAcademicRecord when same-batch StudentProfileOwnership binds the inactive tutee to an active participant user", async () => {
    const mock = createMockTx(boundaryState());
    await expect(
      applyRecords(
        mock.db,
        [
          file("Tutee", [
            {
              id: "batch-owned-tutee",
              englishName: "Batch Learner",
              status: "INACTIVE",
              intakeTermId: "past-term",
            },
          ]),
          file("HistoricalAcademicRecord", [
            {
              id: "har-batch-owned",
              tuteeId: "batch-owned-tutee",
              schoolYear: "24-25",
              rawGrade: "10",
              source: "Archive",
            },
          ]),
          file("StudentProfileOwnership", [
            { tuteeId: "batch-owned-tutee", userId: "active-crew" },
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/inactive, departed, or retired account/i);
  });

  it("rejects LegacySignupDecline when a StudentSurvey for the same tutee is imported in the same batch", async () => {
    const mock = createMockTx(boundaryState());
    await expect(
      applyRecords(
        mock.db,
        [
          file("Tutee", [
            {
              id: "batch-survey-tutee",
              englishName: "Batch Learner",
              status: "INACTIVE",
              intakeTermId: "past-term",
            },
          ]),
          file("StudentSurvey", [
            {
              id: "batch-survey",
              email: "batch@example.test",
              intakeTermId: "past-term",
              tuteeId: "batch-survey-tutee",
              state: "RECALLED",
            },
          ]),
          file("LegacySignupDecline", [
            makeDeclineRow("batch-survey-tutee", "past-term"),
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/inactive legacy profile/i);
  });

  it("rejects child records when parent CSV skips an identical existing active row", async () => {
    const mock = createMockTx({
      ...boundaryState(),
      existingMatch: (table) =>
        table === "Tutor" ? [{ matches: true }] : [],
    });
    await expect(
      applyRecords(
        mock.db,
        [
          file("Tutor", [
            {
              id: "active-tutor",
              englishName: "Live Tutor",
              status: "ACTIVE",
            },
          ]),
          file("TutorStatusRequest", [
            {
              id: "tsr-after-skip",
              tutorId: "active-tutor",
              kind: "OPT_OUT",
              state: "APPROVED",
            },
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/inactive tutor/i);
  });

  it("accepts valid historical targets across all four models (existing DB targets and same-batch archive targets)", async () => {
    const mock = createMockTx(boundaryState());
    const summary = await applyRecords(
      mock.db,
      [
        file("Term", [
          {
            id: "batch-past-term",
            schoolYear: "23-24",
            quarter: "Q2",
            name: "23-24 Q2",
            active: false,
          },
        ]),
        file("Tutor", [
          {
            id: "batch-graduated-tutor",
            englishName: "Batch Past Tutor",
            status: "GRADUATED",
          },
        ]),
        file("Tutee", [
          {
            id: "batch-past-tutee",
            englishName: "Batch Past Tutee",
            status: "INACTIVE",
            intakeTermId: "batch-past-term",
          },
        ]),
        file("LegacySignupDecline", [
          makeDeclineRow("past-tutee", "past-term"),
          makeDeclineRow("batch-past-tutee", "batch-past-term"),
        ]),
        file("TutorStatusRequest", [
          {
            id: "tsr-grad",
            tutorId: "graduated-tutor",
            kind: "OPT_OUT",
            state: "APPROVED",
          },
          {
            id: "tsr-optout",
            tutorId: "opted-out-tutor",
            kind: "OPT_OUT",
            state: "APPROVED",
          },
          {
            id: "tsr-arch",
            tutorId: "archived-tutor",
            kind: "REENTRY",
            state: "DENIED",
          },
          {
            id: "tsr-trans",
            tutorId: "transferred-tutor",
            kind: "OPT_OUT",
            state: "RECALLED",
          },
          {
            id: "tsr-batch",
            tutorId: "batch-graduated-tutor",
            kind: "OPT_OUT",
            state: "APPROVED",
          },
        ]),
        file("CrewStatusRequest", [
          {
            id: "csr-optout",
            userId: "opted-out-crew",
            kind: "OPT_OUT",
            state: "APPROVED",
          },
          {
            id: "csr-inactive",
            userId: "inactive-crew",
            kind: "REENTRY",
            state: "DENIED",
          },
          {
            id: "csr-null",
            userId: "non-crew-user",
            kind: "OPT_OUT",
            state: "RECALLED",
          },
          {
            id: "csr-merged",
            userId: "merged-crew",
            kind: "OPT_OUT",
            state: "APPROVED",
          },
          {
            id: "csr-voided",
            userId: "voided-crew",
            kind: "OPT_OUT",
            state: "APPROVED",
          },
          {
            id: "csr-departed",
            userId: "departed-crew",
            kind: "OPT_OUT",
            state: "APPROVED",
          },
        ]),
        file("HistoricalAcademicRecord", [
          {
            id: "har-grad-tutor",
            tutorId: "graduated-tutor",
            tuteeId: null,
            schoolYear: "24-25",
            rawGrade: "12",
            source: "Archive",
          },
          {
            id: "har-null-year-tutee",
            tutorId: null,
            tuteeId: "past-tutee",
            schoolYear: null,
            rawGrade: "10",
            source: "Archive",
          },
          {
            id: "har-linked-inactive-tutor",
            tutorId: "archived-tutor-inactive-owner",
            tuteeId: null,
            schoolYear: "24-25",
            rawGrade: "11",
            source: "Archive",
          },
          {
            id: "har-linked-inactive-tutee",
            tutorId: null,
            tuteeId: "past-tutee-inactive-owner",
            schoolYear: "24-25",
            rawGrade: "9",
            source: "Archive",
          },
          {
            id: "har-batch-tutor",
            tutorId: "batch-graduated-tutor",
            tuteeId: null,
            schoolYear: "23-24",
            rawGrade: "12",
            source: "Archive",
          },
          {
            id: "har-batch-tutee",
            tutorId: null,
            tuteeId: "batch-past-tutee",
            schoolYear: "23-24",
            rawGrade: "10",
            source: "Archive",
          },
        ]),
      ],
      { prelockedUsers: true },
    );
    expect(summary).toEqual([
      { table: "Term", created: 1, skipped: 0 },
      { table: "Tutor", created: 1, skipped: 0 },
      { table: "Tutee", created: 1, skipped: 0 },
      { table: "HistoricalAcademicRecord", created: 6, skipped: 0 },
      { table: "TutorStatusRequest", created: 5, skipped: 0 },
      { table: "CrewStatusRequest", created: 6, skipped: 0 },
      { table: "LegacySignupDecline", created: 2, skipped: 0 },
    ]);
  });

  it("preserves idempotent skipping for existing native rows across all four models", async () => {
    const mock = createMockTx({
      ...boundaryState(),
      existingMatch: () => [{ matches: true }],
    });
    const summary = await applyRecords(
      mock.db,
      [
        file("LegacySignupDecline", [
          makeDeclineRow("active-tutee", "active-term"),
        ]),
        file("TutorStatusRequest", [
          {
            id: "existing-tsr",
            tutorId: "active-tutor",
            kind: "OPT_OUT",
            state: "APPROVED",
          },
        ]),
        file("CrewStatusRequest", [
          {
            id: "existing-csr",
            userId: "active-crew",
            kind: "OPT_OUT",
            state: "APPROVED",
          },
        ]),
        file("HistoricalAcademicRecord", [
          {
            id: "existing-har",
            tutorId: "active-tutor",
            schoolYear: "26-27",
            rawGrade: "11",
            source: "Native",
          },
        ]),
      ],
      { prelockedUsers: true },
    );
    expect(summary.every((s) => s.created === 0 && s.skipped === 1)).toBe(true);
    expect(mock.insertedSqlPayloads).toHaveLength(0);
  });
});

describe("Issue #1359: DisciplinaryCard.excuseId exclusion, round-trip import, active-term excuse guard, and RECORD_TABLES FK parity", () => {
  const createdTs = "2024-10-15T14:30:00.000Z";
  const updatedTs = "2024-10-15T14:35:00.000Z";
  // PostgreSQL to_jsonb(timestamp without time zone) omits the trailing Z.
  const pgCreatedTs = "2024-10-15T14:30:00";
  const pgUpdatedTs = "2024-10-15T14:35:00";

  it("omits DisciplinaryCard.excuseId and Session.planningCohortId from exported templates and excludes operational excuse/planning tables", async () => {
    const mock = createMockTx();
    const exported = await exportRecords(mock.db, true);

    expect(
      exported.files.some((entry) =>
        /^SessionTuteeExcuse\.csv$|^SessionPlan/.test(entry.name),
      ),
    ).toBe(false);

    const cardFile = exported.files.find(
      (entry) => entry.name === "DisciplinaryCard.csv",
    );
    expect(cardFile).toBeDefined();
    const [cardHeader] = parseRecordCsv(cardFile!.text);
    expect(cardHeader).toBeDefined();
    expect(cardHeader).not.toContain("excuseId");
    expect(cardHeader).toEqual(
      expect.arrayContaining([
        "id",
        "tuteeId",
        "color",
        "source",
        "reason",
        "reviewStatus",
        "sessionId",
        "createdAt",
        "updatedAt",
      ]),
    );

    const sessionFile = exported.files.find(
      (entry) => entry.name === "Session.csv",
    );
    expect(sessionFile).toBeDefined();
    const [sessionHeader] = parseRecordCsv(sessionFile!.text);
    expect(sessionHeader).not.toContain("planningCohortId");
  });

  it("round-trips an auto-issued excuse DisciplinaryCard without FK violations, omitting excuseId and preserving card fields and timestamps", async () => {
    const representedTables = new Set(TEST_SCHEMA.map((column) => column.table));
    const fullExportSchema: ColumnMeta[] = [
      ...TEST_SCHEMA,
      ...RECORD_TABLES.filter((table) => !representedTables.has(table)).map(
        (table) => col(table, "id", { primary: true }),
      ),
    ];
    const sourceMock = createMockTx({
      schemaColumns: fullExportSchema,
      exportRows: {
        Tutee: [
          {
            id: "tutee-excused",
            englishName: "Past Excused Learner",
            email: "past.excused@example.test",
            intakeTermId: "past-term",
            status: "INACTIVE",
          },
        ],
        DisciplinaryCard: [
          {
            id: "card-auto-excuse-1",
            tuteeId: "tutee-excused",
            color: "RED",
            source: "AUTO",
            reason: "Automatic red card after 3 excused absences",
            reviewStatus: "VALID",
            reviewNote: null,
            reviewedAt: null,
            reviewedById: null,
            issuedByTutorId: null,
            sessionId: null,
            excuseId: "live-excuse-999",
            createdAt: pgCreatedTs,
            updatedAt: pgUpdatedTs,
          },
        ],
      },
    });

    const exported = await exportRecords(sourceMock.db, false);
    const exportedCardFile = exported.files.find(
      (entry) => entry.name === "DisciplinaryCard.csv",
    )!;
    const exportedTuteeFile = exported.files.find(
      (entry) => entry.name === "Tutee.csv",
    )!;

    const [header, dataRow] = parseRecordCsv(exportedCardFile.text);
    expect(header).not.toContain("excuseId");
    expect(exportedCardFile.text).not.toContain("excuseId");
    expect(exportedCardFile.text).not.toContain("live-excuse-999");
    expect(dataRow).toBeDefined();

    // Import into a clean target database that has NO SessionTuteeExcuse rows.
    const targetMock = createMockTx({
      terms: {
        "past-term": {
          id: "past-term",
          active: false,
          schoolYear: "24-25",
          quarter: "Q1",
        },
      },
    });
    const summary = await applyRecords(
      targetMock.db,
      [exportedTuteeFile, exportedCardFile],
      { prelockedUsers: true },
    );

    expect(summary).toEqual([
      { table: "Tutee", created: 1, skipped: 0 },
      { table: "DisciplinaryCard", created: 1, skipped: 0 },
    ]);
    const insertedCard = targetMock.insertedSqlPayloads.find(
      (payload) => payload.table === "DisciplinaryCard",
    );
    expect(insertedCard).toBeDefined();
    expect(insertedCard!.row).not.toHaveProperty("excuseId");
    expect(insertedCard!.row).toMatchObject({
      id: "card-auto-excuse-1",
      tuteeId: "tutee-excused",
      color: "RED",
      source: "AUTO",
      reason: "Automatic red card after 3 excused absences",
      reviewStatus: "VALID",
      sessionId: null,
      createdAt: createdTs,
      updatedAt: updatedTs,
    });

    // Re-importing the exported CSV into a DB where the card already exists skips idempotently.
    let matchedRowCandidate: Record<string, unknown> | null = null;
    const retryMock = createMockTx({
      existingMatch: (tbl, candidate) => {
        if (tbl === "DisciplinaryCard") matchedRowCandidate = candidate;
        return [{ matches: true }];
      },
    });
    const retrySummary = await applyRecords(
      retryMock.db,
      [exportedCardFile],
      { prelockedUsers: true },
    );
    expect(retrySummary).toEqual([
      { table: "DisciplinaryCard", created: 0, skipped: 1 },
    ]);
    expect(retryMock.insertedSqlPayloads).toHaveLength(0);
    expect(matchedRowCandidate).not.toBeNull();
    expect(matchedRowCandidate).not.toHaveProperty("excuseId");
  });

  it.each([
    ["non-null excuseId", "excuse-live-1"],
    ["null excuseId (\\N)", null],
    ["empty excuseId", ""],
  ])(
    "rejects legacy or crafted DisciplinaryCard.csv containing an excuseId column (%s)",
    async (_label, excuseIdValue) => {
      const mock = createMockTx({
        tutees: {
          "past-tutee": { id: "past-tutee", status: "INACTIVE" },
        },
      });
      await expect(
        applyRecords(
          mock.db,
          [
            file("DisciplinaryCard", [
              {
                id: "crafted-card",
                tuteeId: "past-tutee",
                color: "RED",
                source: "AUTO",
                reason: "Auto red card",
                reviewStatus: "VALID",
                excuseId: excuseIdValue,
              },
            ]),
          ],
          { prelockedUsers: true },
        ),
      ).rejects.toThrow(/unknown or duplicate columns/);
      expect(mock.insertedSqlPayloads).toHaveLength(0);
    },
  );

  it("matches Session.planningCohortId rejection convention for crafted Session.csv", async () => {
    const mock = createMockTx({});
    await expect(
      applyRecords(
        mock.db,
        [
          file("Session", [
            {
              id: "crafted-session",
              planningCohortId: "live-cohort-1",
            },
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/unknown or duplicate columns/);
    expect(mock.insertedSqlPayloads).toHaveLength(0);
  });

  it("rejects StudentAppeal targeting a DisciplinaryCard linked to an active-term excuse, and allows inactive-term excuse cards", async () => {
    const activeMock = createMockTx({
      tutees: {
        "past-tutee": { id: "past-tutee", status: "INACTIVE" },
      },
      cards: {
        "active-excuse-card": {
          id: "active-excuse-card",
          tuteeId: "past-tutee",
          reviewStatus: "VALID",
          tutee: { status: "INACTIVE" },
          session: null,
          excuse: {
            cohort: { plan: { term: { active: true } } },
          },
        },
      },
    });
    await expect(
      applyRecords(
        activeMock.db,
        [
          file("StudentAppeal", [
            {
              id: "appeal-active-excuse",
              studentId: "past-tutee",
              cardId: "active-excuse-card",
              body: "Appeal against active-term excuse card",
              state: "REJECTED",
            },
          ]),
        ],
        { prelockedUsers: true },
      ),
    ).rejects.toThrow(/active term/i);
    expect(activeMock.insertedSqlPayloads).toHaveLength(0);

    const inactiveMock = createMockTx({
      tutees: {
        "past-tutee": { id: "past-tutee", status: "INACTIVE" },
      },
      cards: {
        "past-excuse-card": {
          id: "past-excuse-card",
          tuteeId: "past-tutee",
          reviewStatus: "VALID",
          tutee: { status: "INACTIVE" },
          session: null,
          excuse: {
            cohort: { plan: { term: { active: false } } },
          },
        },
      },
    });
    const summary = await applyRecords(
      inactiveMock.db,
      [
        file("StudentAppeal", [
          {
            id: "appeal-past-excuse",
            studentId: "past-tutee",
            cardId: "past-excuse-card",
            body: "Appeal against past-term excuse card",
            state: "REJECTED",
          },
        ]),
      ],
      { prelockedUsers: true },
    );
    expect(summary).toEqual([
      { table: "StudentAppeal", created: 1, skipped: 0 },
    ]);
  });

  it("omits every Prisma FK column on RECORD_TABLES that points to a table excluded from RECORD_TABLES", async () => {
    const schemaSource = readFileSync(
      resolve(process.cwd(), "prisma/schema.prisma"),
      "utf8",
    );
    const modelBodies = new Map<string, string>();
    for (const match of schemaSource.matchAll(
      /model\s+(\w+)\s*\{([\s\S]*?)\n\}/g,
    )) {
      modelBodies.set(match[1]!, match[2]!);
    }
    const enumNames = new Set(
      [...schemaSource.matchAll(/enum\s+(\w+)\s*\{/g)].map((m) => m[1]!),
    );
    const scalarTypes = new Set([
      "String",
      "Int",
      "BigInt",
      "Float",
      "Boolean",
      "DateTime",
      "Json",
      "Bytes",
    ]);
    const recordTableSet = new Set<string>(RECORD_TABLES);
    const schemaColumns: ColumnMeta[] = [];
    const excludedFks: { table: string; column: string; target: string }[] = [];

    for (const table of RECORD_TABLES) {
      const body = modelBodies.get(table);
      expect(body, `Prisma model ${table} must exist`).toBeDefined();
      const lines = body!
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("//"));

      const compositePk = new Set<string>();
      for (const line of lines) {
        const idMatch = /^@@id\(\[([^\]]+)\]\)/.exec(line);
        if (idMatch) {
          for (const key of idMatch[1]!.split(",")) {
            compositePk.add(key.trim());
          }
        }
      }

      for (const line of lines) {
        if (line.startsWith("@@")) continue;
        const relMatch =
          /^(\w+)\s+(\w+)\??\s+.*@relation\(([^)]*)\)/.exec(line);
        if (relMatch?.[3]?.includes("fields:")) {
          const targetModel = relMatch[2]!;
          const fieldsMatch = /fields:\s*\[([^\]]+)\]/.exec(relMatch[3]);
          if (fieldsMatch && !recordTableSet.has(targetModel)) {
            for (const fkCol of fieldsMatch[1]!.split(",")) {
              excludedFks.push({
                table,
                column: fkCol.trim(),
                target: targetModel,
              });
            }
          }
          continue;
        }
        const fieldMatch = /^(\w+)\s+(\w+)(\[\])?(\?)?/.exec(line);
        if (!fieldMatch) continue;
        const [, name, rawType, isList, isOptional] = fieldMatch;
        if (!scalarTypes.has(rawType!) && !enumNames.has(rawType!)) continue;
        schemaColumns.push(
          col(table, name!, {
            type: isList ? "_text" : rawType === "DateTime" ? "timestamp" : "text",
            nullable: Boolean(isOptional),
            defaulted: line.includes("@default("),
            primary: line.includes("@id") || compositePk.has(name!),
          }),
        );
      }
    }

    // Confirm the schema parser actually discovered the expected excluded-table FKs.
    expect(excludedFks).toEqual(
      expect.arrayContaining([
        {
          table: "DisciplinaryCard",
          column: "excuseId",
          target: "SessionTuteeExcuse",
        },
        {
          table: "Session",
          column: "planningCohortId",
          target: "SessionPlanCohort",
        },
        { table: "User", column: "personId", target: "Person" },
        { table: "Tutor", column: "personId", target: "Person" },
        { table: "Tutee", column: "personId", target: "Person" },
      ]),
    );

    const mock = createMockTx({ schemaColumns });
    const exported = await exportRecords(mock.db, true);
    const headersByTable = new Map(
      exported.files.map((entry) => [
        entry.name.slice(0, -4),
        parseRecordCsv(entry.text)[0] ?? [],
      ]),
    );

    for (const { table, column, target } of excludedFks) {
      const header = headersByTable.get(table) ?? [];
      expect(
        header,
        `${table}.${column} references excluded model ${target} and must be omitted by catalogue(tx)`,
      ).not.toContain(column);
    }
  });

  it("P1-19 fails closed in production when AUTH_SECRET is missing or blank", () => {
    const sample = [file("Room", [{ id: "r1", name: "101" }])];
    try {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("AUTH_SECRET", "");
      expect(() => previewTicket(sample, "head-1")).toThrow(/AUTH_SECRET/);

      vi.stubEnv("AUTH_SECRET", "   ");
      expect(() => previewTicket(sample, "head-1")).toThrow(/AUTH_SECRET/);

      vi.stubEnv("AUTH_SECRET", "a-valid-production-secret-at-least-32-chars!");
      expect(previewTicket(sample, "head-1")).toMatch(/^\d+\.[a-f0-9]{64}$/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
