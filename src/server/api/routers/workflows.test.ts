import { beforeEach, afterAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { currentPolicy } from "~/server/policy-acceptance";
import {
  acceptStudentPolicy,
  prepareStudentAction,
  studentPolicyStatus,
} from "~/server/student-workflow";
import { policyActionTarget } from "~/lib/policy-evidence";
import { reconcileApplication } from "~/server/tutors/application-status";
import { hashPassword } from "~/server/auth/password";
import { syncSessionFlag } from "~/server/crew/flags";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import * as flags from "~/server/crew/flags";
import {
  completeRegistration,
  registrationCompletionProof,
} from "~/server/auth/registration";
import { initializeProgram } from "~/server/program/bootstrap";
import { confirmEmailChange } from "~/server/auth/email-change";
import { hashCode } from "~/server/auth/registration";
import { auditActorScope, databaseScope } from "~/server/db-scope";
import { parseProposal } from "~/server/approvals";
import { lockEntity, type DomainDb } from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username";
import * as audit from "~/server/audit/log";
import { availableSubjectIds } from "~/server/subject-willingness";
import { ensureSessionPlanningWindow } from "~/server/session-planning";
import {
  INTERVIEW_HOURS_REASON,
  interviewHoursId,
} from "~/server/interview-hours";

const password = "ReviewPassword123!";

// The responsive adjustment view must preserve the same server-side data and permissions.
it("hour adjustments preserve month, fractional amount and full reason through create/list/delete", async () => {
  const reason =
    "Synthetic adjustment explanation. " + "UnbrokenReason".repeat(20);
  const adjustment = await caller().admin.createAdjustment({
    tutorId: "review-tutor",
    month: "2026-09",
    type: "EXTRA",
    amount: 1.5,
    reason,
  });
  expect(adjustment).toMatchObject({
    month: "2026-09",
    amount: 1.5,
    reason,
    schoolYear: "26-27",
    quarter: "Q1",
  });
  expect(await caller().admin.adjustments({ month: "2026-09" })).toEqual([
    expect.objectContaining({
      id: adjustment.id,
      month: "2026-09",
      amount: 1.5,
      reason,
    }),
  ]);
  expect(await caller().admin.adjustments({ month: "2026-10" })).toEqual([]);
  await caller().admin.deleteAdjustment({ id: adjustment.id });
  expect(await db.serviceHourAdjustment.count()).toBe(0);
});

it("hour adjustments redact viewer reasons and reject direct viewer writes", async () => {
  const input = {
    tutorId: "review-tutor",
    month: "2026-09",
    type: "PUNISHMENT" as const,
    amount: 0.5,
    reason: "Private synthetic reason",
  };
  const adjustment = await caller().admin.createAdjustment(input);
  const viewer = caller("VIEWER", "review-viewer");
  expect(await viewer.admin.adjustments({})).toEqual([
    expect.objectContaining({
      id: adjustment.id,
      month: "2026-09",
      reason: null,
    }),
  ]);
  await expect(viewer.admin.createAdjustment(input)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(
    viewer.admin.deleteAdjustment({ id: adjustment.id }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.serviceHourAdjustment.count()).toBe(1);
});

it("hour adjustments reject tutor access and malformed month input", async () => {
  const input = {
    tutorId: "review-tutor",
    month: "2026-09",
    type: "EXTRA" as const,
    amount: 1,
  };
  await expect(tutor().admin.adjustments({})).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(tutor().admin.createAdjustment(input)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(
    caller().admin.createAdjustment({ ...input, month: "2026-9" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    caller().admin.createAdjustment({ ...input, amount: 0 }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.serviceHourAdjustment.count()).toBe(0);
});

it("hour adjustments cannot be written when the service-hours module is disabled", async () => {
  const input = {
    tutorId: "review-tutor",
    month: "2026-09",
    type: "EXTRA" as const,
    amount: 1,
  };
  const adjustment = await caller().admin.createAdjustment(input);
  await db.programFeature.create({
    data: { key: "SERVICE_HOURS", enabled: false },
  });
  await expect(caller().admin.createAdjustment(input)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(
    caller().admin.deleteAdjustment({ id: adjustment.id }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.serviceHourAdjustment.count()).toBe(1);
});

it("hour adjustments queue coordinator writes without changing live records", async () => {
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "COORDINATOR" },
  });
  const coordinator = caller("COORDINATOR", "review-viewer");
  const input = {
    tutorId: "review-tutor",
    month: "2026-09",
    type: "EXTRA" as const,
    amount: 1,
  };
  await expect(coordinator.admin.createAdjustment(input)).rejects.toMatchObject(
    { code: "PRECONDITION_FAILED" },
  );
  expect(await db.serviceHourAdjustment.count()).toBe(0);
  const adjustment = await caller().admin.createAdjustment(input);
  await expect(
    coordinator.admin.deleteAdjustment({ id: adjustment.id }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.serviceHourAdjustment.count()).toBe(1);
  expect(await db.approvalRequest.count()).toBe(2);
});

it("keeps completed and decided interview history when no panel assignments remain", async () => {
  const completed = await db.tutorApplication.create({
    data: {
      name: "Historical completed candidate",
      email: "history-completed@example.test",
      status: "ACCEPTED",
      interviewCompletedAt: new Date("2026-09-01"),
      interviewDurationMin: 40,
    },
  });
  const decided = await db.tutorApplication.create({
    data: {
      name: "Historical decided candidate",
      email: "history-decided@example.test",
      status: "REJECTED",
      decisionComment: "Retained panel decision",
    },
  });
  const all = await caller().interviewManagement.options({ completion: "ALL" });
  expect(all.applications.rows.map((row) => row.id)).toEqual(
    expect.arrayContaining([completed.id, decided.id]),
  );
  const history = await caller().interviewManagement.options({
    completion: "COMPLETED",
  });
  expect(history.applications.rows.map((row) => row.id)).toEqual([
    completed.id,
  ]);
});

it("keeps willingness independent of approved grants with interviews disabled", async () => {
  await db.programFeature.upsert({
    where: { key: "INTERVIEWS" },
    create: { key: "INTERVIEWS", enabled: false },
    update: { enabled: false },
  });
  const input = { tutorId: "review-tutor", subjectId: "review-subject" };
  await caller().interviewManagement.qualify({ ...input, qualified: true });
  expect(await availableSubjectIds(db, input.tutorId)).toEqual([]);
  const grants = await db.qualificationGrant.findMany();
  await tutor().subjectAvailability.setMine({
    subjectId: input.subjectId,
    willing: true,
  });
  expect(await availableSubjectIds(db, input.tutorId)).toEqual([
    input.subjectId,
  ]);
  await caller().subjectAvailability.setWillingness({
    ...input,
    willing: false,
  });
  expect(await availableSubjectIds(db, input.tutorId)).toEqual([]);
  expect(await db.qualificationGrant.findMany()).toEqual(grants);
  const result = await caller().subjectAvailability.options();
  expect(result.willingness).toEqual([
    expect.objectContaining({ ...input, willing: false }),
  ]);
  expect(result.grants).toHaveLength(grants.length);
  await tutor().subjectAvailability.setMine({
    subjectId: input.subjectId,
    willing: true,
  });
  await caller().interviewManagement.qualify({ ...input, qualified: false });
  expect((await tutor().subjectAvailability.mine())[0]?.willing).toBe(true);
  expect(await availableSubjectIds(db, input.tutorId)).toEqual([]);
});

it("enforces staff-only subject reads/writes and fresh tutor access for self willingness", async () => {
  const input = {
    tutorId: "review-tutor",
    subjectId: "review-subject",
    willing: true,
  };
  await expect(tutor().subjectAvailability.options()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(
    tutor().subjectAvailability.setWillingness(input),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    caller("VIEWER", "review-viewer").subjectAvailability.options(),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.user.update({
    where: { id: "review-user" },
    data: { tutorAccessRevoked: true },
  });
  await expect(
    tutor().subjectAvailability.setMine(input),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.user.update({
    where: { id: "review-user" },
    data: { tutorAccessRevoked: false },
  });
  await db.tutor.update({
    where: { id: "review-tutor" },
    data: { status: "OPTED_OUT" },
  });
  await expect(
    tutor().subjectAvailability.setMine(input),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.tutorSubjectWillingness.count()).toBe(0);
});
it("projects materialized current labels and handles without changing stored names or read access", async () => {
  await db.user.create({
    data: {
      id: "blank-current-crew",
      email: "blank-current-crew@example.test",
      username: "crew.handle",
      name: "  ",
      role: "CREW",
      crewStatus: "ACTIVE",
    },
  });
  await db.user.update({
    where: { id: "review-user" },
    data: { username: "tutor.handle" },
  });
  await db.tutor.update({
    where: { id: "review-tutor" },
    data: { englishName: "", username: "tutor.handle" },
  });
  // SQL name triggers materialize a username label at writes. The DTO's
  // canonicalName references that current User.name, not immutable originals.
  const storedCrew = await db.user.findUniqueOrThrow({
    where: { id: "blank-current-crew" },
  });
  const storedTutor = await db.tutor.findUniqueOrThrow({
    where: { id: "review-tutor" },
  });
  expect(storedCrew).toMatchObject({
    name: "crew.handle",
    firstName: null,
    lastName: null,
    preferredName: null,
    alternativeNames: null,
  });
  expect(storedCrew.legacyName?.trim() ?? "").toBe("");
  expect(storedCrew.legacyName).not.toBe("crew.handle");
  const crew = (
    await caller("VIEWER", "review-viewer").admin.crewRoster()
  ).find((row) => row.id === "blank-current-crew");
  expect(crew).toMatchObject({
    name: storedCrew.name,
    canonicalName: storedCrew.name,
    username: "crew.handle",
  });
  const options = await caller().subjectAvailability.options();
  expect(options.tutors.find((row) => row.id === "review-tutor")).toMatchObject(
    { englishName: storedTutor.englishName, username: "tutor.handle" },
  );
  await expect(
    caller("VIEWER", "review-viewer").subjectAvailability.options(),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(
    await db.user.findUniqueOrThrow({ where: { id: "blank-current-crew" } }),
  ).toEqual(storedCrew);
  expect(
    await db.tutor.findUniqueOrThrow({ where: { id: "review-tutor" } }),
  ).toEqual(storedTutor);
});

it("binds self willingness to the authenticated tutor even if input includes another tutor ID", async () => {
  const other = await db.tutor.create({
    data: { englishName: "Other willing tutor" },
  });
  const forged = {
    tutorId: other.id,
    subjectId: "review-subject",
    willing: true,
  };
  await tutor().subjectAvailability.setMine(forged);
  expect(await db.tutorSubjectWillingness.findMany()).toEqual([
    expect.objectContaining({
      tutorId: "review-tutor",
      subjectId: "review-subject",
      willing: true,
    }),
  ]);
  expect(
    (await tutor().subjectAvailability.mine()).every(
      (row) => row.tutorId === "review-tutor",
    ),
  ).toBe(true);
});

it("loads only the authenticated tutor's subject evidence and preserves unknown intent", async () => {
  const other = await db.tutor.create({
    data: { englishName: "Private tutor", status: "ACTIVE" },
  });
  await db.tutorSubjectWillingness.create({
    data: { tutorId: other.id, subjectId: "review-subject", willing: true },
  });
  const own = await tutor().subjectAvailability.mySubjects();
  expect(own.canEdit).toBe(true);
  expect(own.rows.find((row) => row.id === "review-subject")).toMatchObject({
    willing: null,
  });
  await tutor().subjectAvailability.setMine({
    subjectId: "review-subject",
    willing: false,
  });
  expect(
    (await tutor().subjectAvailability.mySubjects()).rows.find(
      (row) => row.id === "review-subject",
    )?.willing,
  ).toBe(false);
  await db.tutor.update({
    where: { id: "review-tutor" },
    data: { status: "OPTED_OUT" },
  });
  expect((await tutor().subjectAvailability.mySubjects()).canEdit).toBe(false);
  await expect(
    caller("VIEWER", "review-viewer").subjectAvailability.mySubjects(),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("shows only qualified subjects to tutors, including inherited grants, while retaining staff history", async () => {
  await db.subject.createMany({
    data: [
      { id: "unqualified", name: "Unqualified subject" },
      { id: "pending", name: "Pending subject" },
      { id: "inherited", name: "Inherited subject" },
    ],
  });
  await db.tutorQualification.create({
    data: {
      tutorId: "review-tutor",
      subjectId: "pending",
      status: "PENDING",
      approvedById: "review-head",
    },
  });
  // Inheritance follows the persisted grant, not current catalogue ordering or willingness.
  await db.qualificationGrant.create({
    data: {
      tutorId: "review-tutor",
      sourceSubjectId: "review-subject",
      subjectId: "inherited",
    },
  });
  await db.tutorSubjectWillingness.createMany({
    data: [
      { tutorId: "review-tutor", subjectId: "unqualified", willing: true },
      { tutorId: "review-tutor", subjectId: "pending", willing: true },
      { tutorId: "review-tutor", subjectId: "inherited", willing: false },
    ],
  });
  const own = await tutor().subjectAvailability.mySubjects();
  expect(own.rows.map((row) => row.id).sort()).toEqual([
    "inherited",
    "review-subject",
  ]);
  expect(own.rows.find((row) => row.id === "inherited")).toMatchObject({
    qualified: true,
    willing: false,
    inheritedFrom: ["Review Math"],
  });
  const staff = await caller().subjectAvailability.options();
  expect(staff.subjects.map((row) => row.id)).toEqual(
    expect.arrayContaining(["unqualified", "pending"]),
  );
  expect(staff.willingness).toHaveLength(3);
  await caller().interviewManagement.qualify({
    tutorId: "review-tutor",
    subjectId: "review-subject",
    qualified: false,
  });
  expect((await tutor().subjectAvailability.mySubjects()).rows).toEqual([]);
  expect(await tutor().subjectAvailability.mine()).toHaveLength(3);
});

it("exposes only open additional qualification requests to the pending-review filter", async () => {
  const data = {
    name: "Pending tutor",
    qualificationReason: "Synthetic qualification evidence",
    email: "pending@example.test",
    type: "ADDITIONAL_SUBJECT" as const,
    requestedTutorId: "review-tutor",
    requestedSubjectId: "review-subject",
  };
  const request = await db.tutorApplication.create({
    data: { ...data, status: "INTERVIEW" },
  });
  expect(
    (await caller().subjectAvailability.options()).pendingRequests,
  ).toEqual([
    { requestedTutorId: "review-tutor", requestedSubjectId: "review-subject" },
  ]);
  await db.tutorApplication.update({
    where: { id: request.id },
    data: {
      status: "REJECTED",
      decisionComment: "Reviewed",
      qualificationDecidedById: "review-head",
      decidedAt: new Date(),
    },
  });
  expect(
    (await caller().subjectAvailability.options()).pendingRequests,
  ).toEqual([]);
});

it("queues coordinator willingness changes and applies them only after independent approval", async () => {
  const previousGrants = await db.qualificationGrant.findMany();
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "COORDINATOR" },
  });
  const input = {
    tutorId: "review-tutor",
    subjectId: "review-subject",
    willing: true,
  };
  await expect(
    caller("COORDINATOR", "review-viewer").subjectAvailability.setWillingness(
      input,
    ),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.tutorSubjectWillingness.count()).toBe(0);
  const proposal = await db.approvalRequest.findFirstOrThrow({
    where: {
      operation: "subjectAvailability.setWillingness",
      state: "PENDING",
    },
  });
  await caller().approval.decide({
    id: proposal.id,
    approve: true,
    note: "Confirmed participant intent",
  });
  expect(await db.tutorSubjectWillingness.findFirst()).toMatchObject(input);
  expect(await db.qualificationGrant.findMany()).toEqual(previousGrants);
});

it("preserves interview records on the new history destination while disabling completion writes", async () => {
  const { app } = await interviewFixture();
  const before = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
    include: { interviewers: true, votes: true },
  });
  await db.programFeature.upsert({
    where: { key: "INTERVIEWS" },
    create: { key: "INTERVIEWS", enabled: false },
    update: { enabled: false },
  });
  expect(
    (
      await caller().interviewManagement.options({ completion: "ALL" })
    ).applications.rows.some((row) => row.id === app.id),
  ).toBe(true);
  await expect(
    caller().interviewManagement.complete({
      applicationId: app.id,
      durationMin: 30,
      completedAt: new Date("2026-09-01"),
      attendedTutorIds: before.interviewers.map((row) => row.tutorId),
      reason: "Disabled completion",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(
    await db.tutorApplication.findUniqueOrThrow({
      where: { id: app.id },
      include: { interviewers: true, votes: true },
    }),
  ).toEqual(before);
});

it("does not replay stale staff willingness over a tutor's more recent choice", async () => {
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "COORDINATOR" },
  });
  const input = {
    tutorId: "review-tutor",
    subjectId: "review-subject",
    willing: true,
  };
  await expect(
    caller("COORDINATOR", "review-viewer").subjectAvailability.setWillingness(
      input,
    ),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  const proposal = await db.approvalRequest.findFirstOrThrow({
    where: {
      operation: "subjectAvailability.setWillingness",
      state: "PENDING",
    },
  });
  await tutor().subjectAvailability.setMine({
    subjectId: input.subjectId,
    willing: false,
  });
  await expect(
    caller().approval.decide({
      id: proposal.id,
      approve: true,
      note: "Outdated intent",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await tutor().subjectAvailability.mine())[0]?.willing).toBe(false);
  expect(
    await db.approvalRequest.findUnique({ where: { id: proposal.id } }),
  ).toMatchObject({ state: "PENDING" });
});

it("filters inactive subjects and unavailable tutors without discarding recorded willingness", async () => {
  const input = {
    tutorId: "review-tutor",
    subjectId: "review-subject",
    willing: true,
  };
  await caller().interviewManagement.qualify({
    tutorId: input.tutorId,
    subjectId: input.subjectId,
    qualified: true,
  });
  await tutor().subjectAvailability.setMine(input);
  await db.subject.update({
    where: { id: input.subjectId },
    data: { active: false },
  });
  expect(await availableSubjectIds(db, input.tutorId)).toEqual([]);
  await expect(
    tutor().subjectAvailability.setMine(input),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await db.subject.update({
    where: { id: input.subjectId },
    data: { active: true },
  });
  await db.user.update({
    where: { id: "review-user" },
    data: { tutorAccessRevoked: true },
  });
  expect(await availableSubjectIds(db, input.tutorId)).toEqual([]);
  await db.user.update({
    where: { id: "review-user" },
    data: { tutorAccessRevoked: false },
  });
  await db.tutor.update({
    where: { id: input.tutorId },
    data: { status: "OPTED_OUT" },
  });
  expect(await availableSubjectIds(db, input.tutorId)).toEqual([]);
  expect(await db.tutorSubjectWillingness.findFirst()).toMatchObject(input);
});

it("excludes archived-level variants but retains legacy level-less subjects and grant snapshots", async () => {
  const input = {
    tutorId: "review-tutor",
    subjectId: "review-subject",
    willing: true,
  };
  await caller().interviewManagement.qualify({
    tutorId: input.tutorId,
    subjectId: input.subjectId,
    qualified: true,
  });
  await tutor().subjectAvailability.setMine(input);
  // The existing fixture is deliberately level-less for migration compatibility.
  expect(await availableSubjectIds(db, input.tutorId)).toEqual([
    input.subjectId,
  ]);
  const grants = await db.qualificationGrant.findMany();
  const level = await db.subjectLevel.create({
    data: { name: "Archived test level", active: false },
  });
  await db.subject.update({
    where: { id: input.subjectId },
    data: { levelId: level.id },
  });
  expect(await availableSubjectIds(db, input.tutorId)).toEqual([]);
  await expect(
    tutor().subjectAvailability.setMine(input),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.qualificationGrant.findMany()).toEqual(grants);
  expect((await tutor().subjectAvailability.mine())[0]?.willing).toBe(true);
  await db.subjectLevel.update({
    where: { id: level.id },
    data: { active: true },
  });
  expect(await availableSubjectIds(db, input.tutorId)).toEqual([
    input.subjectId,
  ]);
});

it.each(["HEAD", "ADMIN", "COORDINATOR"] as const)(
  "%s reads only the selected account's immutable policy history",
  async (role) => {
    await db.user.update({ where: { id: "review-head" }, data: { role } });
    // Empty contact data cannot hide account-ID scoped evidence.
    await db.user.update({ where: { id: "review-user" }, data: { email: "" } });
    const saved = await db.policyAcceptance.findMany({
      where: { userId: "review-user" },
    });
    await db.policyDocument.updateMany({
      data: { body: "New live text", version: "2" },
    });
    const result = await caller(role).student.acceptanceRecords({
      userId: "review-user",
    });
    expect(result.rows.map((row) => row.id).sort()).toEqual(
      saved.map((row) => row.id).sort(),
    );
    expect(result.current[0]).toMatchObject({
      slug: "tutor-policy",
      acceptedAt: null,
      published: true,
    });
    expect(result.rows[0]?.documents?.[0]?.body).toBe("Test consent");
    expect(result.rows[0]?.documents?.[0]?.version).toBe("1");
    expect(
      await db.policyAcceptance.findMany({ where: { userId: "review-user" } }),
    ).toEqual(saved);
    await expect(
      caller(role).student.acceptanceRecords({ userId: "missing" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  },
);

it.each(["STUDENT", "TUTOR", "CREW", "VIEWER"] as const)(
  "%s cannot read another account's policy evidence",
  async (role) => {
    await db.user.update({ where: { id: "review-viewer" }, data: { role } });
    await expect(
      caller(role, "review-viewer").student.acceptanceRecords({
        userId: "review-user",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  },
);

it("paginates acceptance history without leaking another user's tied-time rows", async () => {
  await db.policyAcceptance.deleteMany();
  await db.policyAcceptance.createMany({
    data: Array.from({ length: 25 }, (_, index) => ({
      id: `history-${String(index).padStart(2, "0")}`,
      userId: "review-user",
      slug: "tutor-policy",
      revision: `v${index}`,
      snapshot: [
        { locale: "en", title: "Archived rules", body: `Exact text ${index}` },
      ],
      signature: "Tutor",
      acceptedAt: new Date("2026-09-01"),
    })),
  });
  await db.policyAcceptance.create({
    data: {
      userId: "review-head",
      slug: "tutor-policy",
      revision: "other",
      snapshot: [],
      signature: "Other",
    },
  });
  const first = await caller().student.acceptanceRecords({
    userId: "review-user",
    page: 0,
  });
  const second = await caller().student.acceptanceRecords({
    userId: "review-user",
    page: 1,
  });
  expect(first.more).toBe(true);
  expect(second.more).toBe(false);
  expect(
    new Set([...first.rows, ...second.rows].map((row) => row.id)).size,
  ).toBe(25);
  expect(
    [...first.rows, ...second.rows].every((row) => row.signature === "Tutor"),
  ).toBe(true);
});

it("prompts for both participant capabilities and rejects cross-policy tickets even for identical revisions", async () => {
  await db.user.update({
    where: { id: "review-user" },
    data: { studentId: "review-tutee" },
  });
  await db.policyAcceptance.deleteMany({ where: { userId: "review-user" } });
  const studentPolicy = await studentPolicyStatus(db, "review-user");
  if (studentPolicy?.state !== "review")
    throw new Error("Expected a published policy review");
  const tutorPolicy = await currentPolicy(db, "tutor-policy");
  expect(studentPolicy?.slug).toBe("tutee-policy");
  expect(studentPolicy?.revision).toBe(tutorPolicy.revision);
  const readyPolicy = async (target: string) => {
    const ticket = await prepareStudentAction(
      db,
      "review-user",
      "POLICY",
      target,
    );
    await db.studentActionConfirmation.update({
      where: { id: ticket.id },
      data: { readyAt: new Date(0) },
    });
    return ticket.id;
  };
  const studentTicket = await readyPolicy(studentPolicy.revision);
  await expect(
    acceptStudentPolicy(
      db,
      "review-user",
      tutorPolicy.revision,
      studentTicket,
      "tutor-policy",
    ),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await acceptStudentPolicy(
    db,
    "review-user",
    studentPolicy.revision,
    studentTicket,
  );
  expect(await studentPolicyStatus(db, "review-user")).toMatchObject({
    state: "review",
    slug: "tutor-policy",
  });
  const tutorTicket = await readyPolicy(
    policyActionTarget("tutor-policy", tutorPolicy.revision),
  );
  await acceptStudentPolicy(
    db,
    "review-user",
    tutorPolicy.revision,
    tutorTicket,
    "tutor-policy",
  );
  expect(await studentPolicyStatus(db, "review-user")).toBeNull();
  expect(
    await db.policyAcceptance.count({ where: { userId: "review-user" } }),
  ).toBe(2);
});

it("unchanged publication and pending policy proposals do not invalidate accepted revisions", async () => {
  await caller().admin.upsertPolicy({
    slug: "tutor-policy",
    locale: "en",
    title: "Test policy",
    body: "Test consent",
    version: "1",
  });
  expect(await studentPolicyStatus(db, "review-user")).toBeNull();
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "COORDINATOR" },
  });
  await expect(
    caller("COORDINATOR", "review-viewer").admin.upsertPolicy({
      slug: "tutor-policy",
      locale: "en",
      title: "Draft title",
      body: "Unpublished proposed text",
      version: "2",
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.approvalRequest.count({ where: { state: "PENDING" } })).toBe(
    1,
  );
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "VIEWER" },
  });
  await expect(
    caller("VIEWER", "review-viewer").admin.upsertPolicy({
      slug: "tutor-policy",
      locale: "en",
      title: "Forbidden draft",
      body: "Forbidden unpublished policy",
      version: "3",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.approvalRequest.count()).toBe(1);
  expect(await studentPolicyStatus(db, "review-user")).toBeNull();
});

it("pending policy blocks participation while personal account, history and messages remain readable", async () => {
  const student = await studentAccount();
  await db.policyDocument.updateMany({
    data: { body: "Published revision requiring consent" },
  });
  await expect(
    tutor().tutor.submitAttendance(attendance()),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(student.student.me()).resolves.toBeDefined();
  await expect(student.account.me()).resolves.toBeDefined();
  await expect(student.messaging.inbox()).resolves.toEqual([]);
  await expect(tutor().account.me()).resolves.toBeDefined();
  await expect(tutor().messaging.inbox()).resolves.toEqual([]);
});

it.each([false, true])(
  "persists staff provenance through partial/full assignment and reload with linked account=%s",
  async (linked) => {
    const subjectOne = await db.subject.create({
      data: { name: "Staff-entry Math" },
    });
    const subjectTwo = await db.subject.create({
      data: { name: "Staff-entry Biology" },
    });

    const teacher = await db.tutor.create({
      data: { englishName: "Staff-entry Tutor", status: "ACTIVE" },
    });
    for (const subject of [subjectOne, subjectTwo])
      await db.tutorQualification.create({
        data: {
          tutorId: teacher.id,
          subjectId: subject.id,
          approvedById: "review-head",
          grants: { create: { subjectId: subject.id } },
        },
      });
    const student = await caller().admin.createTutee({
      englishName: "Staff entry",
      status: "PENDING",
      firstChoiceId: subjectOne.id,
      secondChoiceId: subjectTwo.id,
    });
    expect(student.signupSource).toBe("STAFF");
    const account = linked
      ? await db.user.create({
          data: {
            email: "staff-entered@example.test",
            role: "STUDENT",
            studentId: student.id,
          },
        })
      : null;
    await expect(
      caller().admin.assignSignup({
        tuteeId: student.id,
        expectedUpdatedAt: student.updatedAt,
        assignments: [{ subject: subjectOne.name, tutorId: teacher.id }],
      }),
    ).resolves.toMatchObject({ fulfilled: false });
    const partial = await db.tutee.findUniqueOrThrow({
      where: { id: student.id },
    });
    expect(partial).toMatchObject({
      status: "PENDING",
      signupSource: "STAFF",
      createdAt: student.createdAt,
    });
    expect(
      await db.pairingTutee.count({ where: { tuteeId: student.id } }),
    ).toBe(1);
    await expect(
      caller().admin.assignSignup({
        tuteeId: student.id,
        expectedUpdatedAt: partial.updatedAt,
        assignments: [{ subject: subjectTwo.name, tutorId: teacher.id }],
      }),
    ).resolves.toMatchObject({ fulfilled: true });
    const reloaded = (await caller().admin.tutees()).find(
      (row) => row.id === student.id,
    );
    expect(reloaded).toMatchObject({
      status: "ACTIVE",
      signupSource: "STAFF",
      createdAt: student.createdAt,
      user: account ? { id: account.id } : null,
    });
    expect(
      await db.pairingTutee.count({ where: { tuteeId: student.id } }),
    ).toBe(2);
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: "review-tutee" } }))
        .signupSource,
    ).toBe("UNKNOWN");
  },
);

it("interview summaries include waiting applicants, schedule, chair and searchable panel/subjects", async () => {
  const { app, panel } = await interviewFixture();
  const schedule = new Date("2026-09-12T08:00:00Z");
  await db.tutorApplication.update({
    where: { id: app.id },
    data: { interviewAt: schedule },
  });
  const pending = await db.tutorApplication.create({
    data: { name: "Waiting for panel", email: "waiting@example.test" },
  });
  const all = await caller().interviewManagement.options({
    completion: "OPEN",
  });
  expect(
    all.applications.rows.find((row) => row.id === pending.id)?.interviewers,
  ).toEqual([]);
  const scheduled = all.applications.rows.find((row) => row.id === app.id);
  expect(scheduled?.interviewAt).toEqual(schedule);
  expect(scheduled?.interviewers.some((panelist) => panelist.isHead)).toBe(
    true,
  );
  const byPanel = await caller().interviewManagement.options({
    search: panel[0]!.englishName,
    completion: "ALL",
  });
  expect(byPanel.applications.rows.map((row) => row.id)).toEqual([app.id]);
  const bySubject = await caller().interviewManagement.options({
    search: "Review Math",
    completion: "ALL",
  });
  expect(bySubject.applications.rows.map((row) => row.id)).toEqual([app.id]);
  await expect(tutor().interviewManagement.options()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});

it("upgrades legacy meeting deductions across semesters without changing manual adjustments", async () => {
  await db.term.createMany({
    data: [
      { id: "migration-q2", schoolYear: "26-27", quarter: "Q2", name: "Q2" },
      { id: "migration-q3", schoolYear: "26-27", quarter: "Q3", name: "Q3" },
    ],
  });
  // Three Q1 absences exhaust the allowance. The fourth in Q2 costs 0.25.
  // The first in Q3 and an excused meeting must cost nothing after deployment.
  for (let i = 0; i < 6; i++) {
    const id = `migration-meeting-${i}`;
    await db.tutorMeeting.create({
      data: {
        id,
        title: id,
        date: new Date(`2026-09-${String(i + 1).padStart(2, "0")}T23:30:00Z`),
        termId:
          i < 3 ? "review-term" : i === 3 ? "migration-q2" : "migration-q3",
        attendances: {
          create: {
            tutorId: "review-tutor",
            status: i === 5 ? "EXCUSED_ABSENT" : "UNEXCUSED_ABSENT",
          },
        },
      },
    });
    await db.serviceHourAdjustment.create({
      data: {
        id: `mtgabs_${id}_review-tutor`,
        tutorId: "review-tutor",
        month: "2026-09",
        schoolYear: "26-27",
        quarter: "Q1",
        type: "PUNISHMENT",
        amount: 0.125,
      },
    });
  }
  await db.serviceHourAdjustment.create({
    data: {
      id: "manual-adjustment",
      tutorId: "review-tutor",
      month: "2026-09",
      schoolYear: "26-27",
      quarter: "Q1",
      type: "EXTRA",
      amount: 2,
    },
  });
  const sql = readFileSync(
    "prisma/migrations/20260909030000_reconcile_meeting_deductions/migration.sql",
    "utf8",
  );
  // Execute the actual migration including its transaction, like an existing-install upgrade.
  const connection = new pg.Client({
    connectionString: process.env.DATABASE_URL,
  });
  await connection.connect();
  try {
    await connection.query(sql);
  } finally {
    await connection.end();
  }
  expect(
    await db.serviceHourAdjustment.findMany({
      where: { id: { startsWith: "mtgabs_" } },
      select: { id: true, amount: true, quarter: true, month: true },
    }),
  ).toEqual([
    {
      id: "mtgabs_migration-meeting-3_review-tutor",
      amount: 0.25,
      quarter: "Q2",
      month: "2026-09",
    },
  ]);
  expect(
    (
      await db.serviceHourAdjustment.findUniqueOrThrow({
        where: { id: "manual-adjustment" },
      })
    ).amount,
  ).toBe(2);
});
const roomId = "clreviewroom000000000000001";
const sessionFor = (
  role: Session["role"] = "HEAD",
  userId = "review-head",
  tutorId: string | null = null,
): Session => ({
  user: { id: userId, name: "Review Actor", email: `${userId}@example.test` },
  role,
  tutorId,
  sessionVersion: 0,
  historyAccessRevision: 0,
  expires: "2099-01-01T00:00:00Z",
});
const caller = (
  role: Session["role"] = "HEAD",
  userId = "review-head",
  tutorId: string | null = null,
) =>
  createCaller({
    db,
    session: sessionFor(role, userId, tutorId),
    headers: new Headers(),
  });
const tutor = () => caller("TUTOR", "review-user", "review-tutor");
const attendance = () => ({
  pairingId: "review-pairing",
  date: new Date("2026-09-07"),
  tutorStatus: "PRESENT" as const,
  tutees: [{ tuteeId: "review-tutee", status: "PRESENT" as const }],
  comments: "Isolated review attendance",
  ratingPreparedness: 4,
  ratingParticipation: 4,
  ratingUnderstanding: 4,
  ratingBehavior: 4,
  ratingProgress: 4,
});

it("filters recorded attendance-flag states without reopening decisions or exposing private notes to observers", async () => {
  const session = await tutor().tutor.submitAttendance(attendance());
  const flag = await db.sessionFlag.create({
    data: {
      sessionId: session.id,
      tutorId: "review-tutor",
      expected: 2,
      observed: 1,
    },
  });
  expect((await caller().admin.sessionFlags()).map((row) => row.id)).toContain(
    flag.id,
  );
  await caller().admin.decideSessionFlag({
    flagId: flag.id,
    action: "WARN",
    note: "Private recorded staff decision",
  });
  expect(await caller().admin.sessionFlags()).toEqual([]);
  const resolved = await caller().admin.sessionFlags({ state: "WARNED" });
  expect(resolved).toEqual([
    expect.objectContaining({
      id: flag.id,
      state: "WARNED",
      decisionNote: "Private recorded staff decision",
    }),
  ]);
  expect(resolved[0]?.resolvedByName).toBeTruthy();
  expect(
    (await caller().admin.sessionFlags({ state: "ALL" })).map((row) => row.id),
  ).toContain(flag.id);
  expect(await caller().admin.sessionFlags({ state: "PENALIZED" })).toEqual([]);
  expect(
    await caller("VIEWER", "review-viewer").admin.sessionFlags({
      state: "ALL",
    }),
  ).toEqual([
    expect.objectContaining({
      state: "WARNED",
      decisionNote: null,
      resolvedByName: null,
    }),
  ]);
  await expect(
    caller().admin.decideSessionFlag({ flagId: flag.id, action: "PENALIZE" }),
  ).rejects.toThrow("already resolved");
  await expect(
    tutor().admin.sessionFlags({ state: "ALL" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.serviceHourAdjustment.count()).toBe(0);
});

beforeEach(async () => {
  // Refuse destructive fixture cleanup anywhere except an explicit local *_test DB.
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  const tables = await db.$queryRaw<
    { tablename: string }[]
  >`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'`;
  await db.$executeRawUnsafe(
    "TRUNCATE " +
      tables
        .map((t) => '"' + t.tablename.replaceAll('"', '""') + '"')
        .join(",") +
      " CASCADE",
  );
  await db.term.create({
    data: {
      id: "review-term",
      schoolYear: "26-27",
      quarter: "Q1",
      name: "Review Q1",
      active: true,
    },
  });
  await db.tutor.create({
    data: {
      id: "review-tutor",
      firstName: "Review",
      lastName: "Tutor",
      englishName: "Review Tutor",
      username: "reviewtutor",
      email: "review-user@example.test",
      status: "ACTIVE",
      gradeLevel: 10,
    },
  });
  await db.user.createMany({
    data: [
      {
        id: "review-head",
        canTranslate: true,
        name: "Review Head",
        email: "review-head@example.test",
        username: "reviewhead",
        role: "HEAD",
        passwordHash: hashPassword(password),
        emailVerifiedAt: new Date(),
      },
      {
        id: "review-user",
        name: "Review Tutor",
        email: "review-user@example.test",
        username: "reviewtutor",
        role: "TUTOR",
        tutorId: "review-tutor",
        passwordHash: hashPassword(password),
        emailVerifiedAt: new Date(),
      },
      {
        id: "review-viewer",
        name: "Review Viewer",
        email: "review-viewer@example.test",
        role: "VIEWER",
        emailVerifiedAt: new Date(),
      },
    ],
  });
  await db.subject.create({
    data: { id: "review-subject", name: "Review Math" },
  });
  // Assignment scenarios start with staff-approved expertise; application intent is insufficient.
  await db.tutorQualification.create({
    data: {
      tutorId: "review-tutor",
      subjectId: "review-subject",
      approvedById: "review-head",
      grants: { create: { subjectId: "review-subject" } },
    },
  });
  await db.timeSlot.create({
    data: {
      id: "review-slot",
      label: "Monday afternoon",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 990,
      active: true,
    },
  });
  await db.room.create({ data: { id: roomId, name: "Review Room" } });
  await db.tutee.create({
    data: {
      id: "review-tutee",
      englishName: "Review Student",
      firstChoiceId: "review-subject",
      status: "ACTIVE",
      preferredContact: "Contact the review guardian",
      notes: "Private staff note",
    },
  });
  await db.pairing.create({
    data: {
      scheduleConfirmed: true,
      id: "review-pairing",
      tutorId: "review-tutor",
      termId: "review-term",
      subject: "Review Math",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 990,
      timeSlotId: "review-slot",
      roomId,
      tutees: { create: { tuteeId: "review-tutee" } },
    },
  });
  for (const slug of ["tutor-policy", "tutee-policy"]) {
    await db.policyDocument.create({
      data: {
        slug,
        locale: "en",
        title: "Test policy",
        body: "Test consent",
        version: "1",
      },
    });
    const policy = await currentPolicy(db, slug);
    for (const userId of ["review-user", "review-head"])
      await db.policyAcceptance.create({
        data: {
          userId,
          slug,
          revision: policy.revision,
          snapshot: policy.documents,
          signature: "Review Actor",
        },
      });
  }
});
afterAll(async () => {
  await db.$disconnect();
});

async function correction(id: string) {
  const rows = await caller().corrections.attendance({ id });
  const s = rows.find((r) => !r.mergeGroupId || r.mergeGroupId === r.id)!;
  return {
    id: s.id,
    expectedUpdatedAt: s.updatedAt,
    reason: "Corrected against the original classroom record",
    date: s.date,
    startMin: s.startMin,
    endMin: s.endMin,
    tutorStatus: s.tutorStatus,
    tutorAbsentReason: s.tutorAbsentReason,
    comments: s.comments,
    online: s.online,
    actualRoomId: s.actualRoomId,
    ratingPreparedness: 4,
    ratingParticipation: 4,
    ratingUnderstanding: 4,
    ratingBehavior: 4,
    ratingProgress: 4,
    tutees: [
      ...new Map(
        rows
          .flatMap((r) => r.tutees)
          .map((t) => [
            t.tuteeId,
            {
              tuteeId: t.tuteeId,
              status: t.status,
              absenceReason: t.absenceReason,
            },
          ]),
      ).values(),
    ],
  };
}

it("metadata corrections preserve reviewed cards and crew penalties", async () => {
  const result = await tutor().tutor.submitAttendance({
    ...attendance(),
    tutees: [{ tuteeId: "review-tutee", status: "UNEXCUSED_ABSENT" }],
  });
  const card = await db.disciplinaryCard.findFirstOrThrow();
  await caller().admin.reviewCard({
    id: card.id,
    expectedUpdatedAt: card.updatedAt,
    reviewStatus: "INVALID",
    reviewNote: "Absence evidence dismissed",
  });
  const flag = await db.sessionFlag.create({
    data: {
      sessionId: result.id,
      tutorId: "review-tutor",
      expected: 1,
      observed: 0,
    },
  });
  await caller().admin.decideSessionFlag({
    flagId: flag.id,
    action: "PENALIZE",
  });
  await caller().corrections.correctAttendance({
    ...(await correction(result.id)),
    comments: "Spelling corrected only",
  });
  expect(await db.disciplinaryCard.count()).toBe(1);
  expect(
    (await db.disciplinaryCard.findUniqueOrThrow({ where: { id: card.id } }))
      .reviewStatus,
  ).toBe("INVALID");
  expect(await db.serviceHourAdjustment.count()).toBe(1);
  expect(
    (await db.sessionFlag.findUniqueOrThrow({ where: { id: flag.id } })).state,
  ).toBe("PENALIZED");
});

it("attendance correction reverses automatic removal, restores current pairing and recomputes hours", async () => {
  await db.disciplinaryCard.create({
    data: {
      tuteeId: "review-tutee",
      color: "RED",
      source: "TUTOR",
      reason: "Existing valid card",
      reviewStatus: "VALID",
    },
  });
  const created = await tutor().tutor.submitAttendance({
    ...attendance(),
    tutees: [{ tuteeId: "review-tutee", status: "UNEXCUSED_ABSENT" }],
  });
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: "review-tutee" } }))
      .status,
  ).toBe("INACTIVE");
  const input = await correction(created.id);
  input.tutees[0]!.status = "PRESENT";
  await caller().corrections.correctAttendance(input);
  expect(
    (await db.session.findUniqueOrThrow({ where: { id: created.id } })).shCount,
  ).toBe(2);
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: "review-tutee" } }))
      .status,
  ).toBe("ACTIVE");
  expect(await db.pairingTutee.count()).toBe(1);
  expect(
    await db.disciplinaryCard.count({
      where: { source: "AUTO", reviewStatus: "INVALID" },
    }),
  ).toBe(1);
  expect(
    (await db.auditLog.findFirstOrThrow({ where: { entityId: created.id } }))
      .details,
  ).toBeTruthy();
  await expect(
    caller().corrections.correctAttendance(input),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("an imported approved removal is historical evidence rather than automatic reinstatement authority", async () => {
  const at = new Date("2026-09-01T00:00:00Z");
  await db.pairingTutee.deleteMany({ where: { tuteeId: "review-tutee" } });
  await db.tutee.update({
    where: { id: "review-tutee" },
    data: { status: "INACTIVE", updatedAt: at },
  });
  const removal = await db.tuteeRemovalRequest.create({
    data: {
      tuteeId: "review-tutee",
      kind: "PUNISHMENT",
      state: "APPROVED",
      resolvedAt: at,
      pairingSnapshot: { pairingIds: ["review-pairing"], status: "ACTIVE" },
    },
  });
  await db.importedRecordProvenance.create({
    data: { entity: "TuteeRemovalRequest", recordId: removal.id },
  });
  expect(
    await auditActorScope.run(
      { id: "review-head", name: "Review Head", role: "HEAD" },
      () => syncPunishmentRemoval(db, "review-tutee"),
    ),
  ).toEqual({ removed: false });
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: "review-tutee" } }))
      .status,
  ).toBe("INACTIVE");
  expect(
    await db.pairingTutee.count({ where: { tuteeId: "review-tutee" } }),
  ).toBe(0);
  expect(
    (
      await db.tuteeRemovalRequest.findUniqueOrThrow({
        where: { id: removal.id },
      })
    ).state,
  ).toBe("APPROVED");
});

it("retains valid imported cards in disciplinary standing after explicit current participation", async () => {
  const cards = await Promise.all(
    [0, 1].map(() =>
      db.disciplinaryCard.create({
        data: { tuteeId: "review-tutee", color: "RED", reviewStatus: "VALID" },
      }),
    ),
  );
  await db.importedRecordProvenance.createMany({
    data: cards.map((card) => ({
      entity: "DisciplinaryCard",
      recordId: card.id,
    })),
  });
  expect(await syncPunishmentRemoval(db, "review-tutee")).toEqual({
    removed: true,
  });
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: "review-tutee" } }))
      .status,
  ).toBe("INACTIVE");
});

it("a merged attendance correction credits the combined block exactly once", async () => {
  await db.pairing.create({
    data: {
      scheduleConfirmed: true,
      id: "merge-pairing",
      tutorId: "review-tutor",
      termId: "review-term",
      subject: "Second subject",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 990,
      tutees: { create: { tuteeId: "review-tutee" } },
    },
  });
  const result = await tutor().tutor.submitAttendance({
    ...attendance(),
    mergePairingIds: ["merge-pairing"],
  });
  await caller().corrections.correctAttendance({
    ...(await correction(result.id)),
    endMin: 1050,
  });
  const sessions = await db.session.findMany();
  expect(sessions).toHaveLength(2);
  expect(sessions.reduce((sum, s) => sum + s.shCount, 0)).toBe(4);
  expect(sessions.filter((s) => s.shCount > 0)).toHaveLength(1);
});

it("patrol retry credits once and reconciles the actual observation date", async () => {
  const result = await tutor().tutor.submitAttendance({
    ...attendance(),
    date: new Date("2026-08-03"),
  });
  const input = {
    submissionKey: crypto.randomUUID(),
    observations: [
      {
        roomId,
        headcount: "ZERO" as const,
        observedAt: new Date("2026-08-03T16:00:00+08:00"),
      },
    ],
  };
  const [a, b] = await Promise.all([
    caller().crew.submitPatrol(input),
    caller().crew.submitPatrol(input),
  ]);
  expect(a.id).toBe(b.id);
  expect(await db.patrol.count()).toBe(1);
  expect(await db.sessionFlag.count({ where: { sessionId: result.id } })).toBe(
    1,
  );
  await expect(
    caller().crew.submitPatrol({ ...input, note: "Changed payload" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("correcting patrol evidence withdraws its flag and linked penalty", async () => {
  await tutor().tutor.submitAttendance(attendance());
  const result = await caller().crew.submitPatrol({
    submissionKey: crypto.randomUUID(),
    observations: [
      {
        roomId,
        headcount: "ZERO",
        observedAt: new Date("2026-09-07T16:00:00+08:00"),
      },
    ],
  });
  const flag = await db.sessionFlag.findFirstOrThrow();
  await caller().admin.decideSessionFlag({
    flagId: flag.id,
    action: "PENALIZE",
  });
  const row = await db.patrol.findUniqueOrThrow({
    where: { id: result.id },
    include: { observations: true },
  });
  await caller().corrections.correctPatrol({
    id: row.id,
    expectedUpdatedAt: row.updatedAt,
    reason: "Observed one student; entry was mistaken",
    note: null,
    observations: row.observations.map((o) => ({ ...o, headcount: "ONE" })),
  });
  expect(await db.serviceHourAdjustment.count()).toBe(0);
  expect(await db.sessionFlag.count()).toBe(0);
});

it("patrol reconciliation failure rolls back patrol hours and observations", async () => {
  await tutor().tutor.submitAttendance(attendance());
  const spy = vi
    .spyOn(flags, "syncSessionFlag")
    .mockRejectedValueOnce(Error("Injected reconciliation failure"));
  try {
    await expect(
      caller().crew.submitPatrol({
        submissionKey: crypto.randomUUID(),
        observations: [
          {
            roomId,
            headcount: "ZERO",
            observedAt: new Date("2026-09-07T16:00:00+08:00"),
          },
        ],
      }),
    ).rejects.toThrow();
  } finally {
    spy.mockRestore();
  }
  expect(await db.patrol.count()).toBe(0);
  expect(await db.patrolObservation.count()).toBe(0);
});

it("revoking an application accepted for an existing account revokes its tutor grant", async () => {
  const app = await db.tutorApplication.create({
    data: { name: "Existing Viewer", email: "review-viewer@example.test" },
  });
  await db.tutorApplication.update({
    where: { id: app.id },
    data: { status: "ACCEPTED" },
  });
  await db.$transaction((tx) => reconcileApplication(tx, app.id));
  const updated = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  expect(updated.promotedTutorId).toBeTruthy();
  expect(
    await db.registrationCode.count({ where: { applicationId: app.id } }),
  ).toBe(0);
  await caller().admin.setApplicationStatus({
    id: app.id,
    expectedUpdatedAt: updated.updatedAt,
    status: "REJECTED",
  });
  expect(
    (
      await db.tutor.findUniqueOrThrow({
        where: { id: updated.promotedTutorId! },
      })
    ).status,
  ).toBe("ARCHIVED");
});

it("concurrent period refresh advances exactly one quarter and rejects a stale retry", async () => {
  const input = {
    confirm: "REFRESH",
    expectedTermId: "review-term",
    expectedPreparation: (await caller().program.nextRecruitment())
      .refreshEvidence,
  };
  const outcomes = await Promise.allSettled([
    caller().admin.refresh(input),
    caller().admin.refresh(input),
  ]);
  expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(await db.term.count({ where: { active: true } })).toBe(1);
  expect(
    (await db.term.findFirstOrThrow({ where: { active: true } })).quarter,
  ).toBe("Q2");
});

it("subject rename keeps paired subject labels consistent", async () => {
  await caller().admin.updateSubject({
    id: "review-subject",
    name: "Renamed Math",
    active: true,
  });
  expect(
    (await db.pairing.findUniqueOrThrow({ where: { id: "review-pairing" } }))
      .subject,
  ).toBe("Renamed Math");
});

it("a viewer cannot correct attendance or read correction snapshots", async () => {
  const result = await tutor().tutor.submitAttendance(attendance());
  const input = await correction(result.id);
  await expect(
    caller("VIEWER", "review-viewer").corrections.correctAttendance(input),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await caller().corrections.correctAttendance(input);
  expect(
    JSON.stringify(await caller("VIEWER", "review-viewer").admin.auditLog()),
  ).not.toContain("ratingPreparedness");
});

it("stale audit undo cannot overwrite a later card review", async () => {
  let card = await db.disciplinaryCard.create({
    data: {
      tuteeId: "review-tutee",
      color: "YELLOW",
      source: "TUTOR",
      reason: "Review correction",
      reviewStatus: "PENDING",
    },
  });
  await caller().admin.reviewCard({
    id: card.id,
    expectedUpdatedAt: card.updatedAt,
    reviewStatus: "VALID",
  });
  const original = await db.auditLog.findFirstOrThrow({
    where: { entityId: card.id },
  });
  card = await db.disciplinaryCard.findUniqueOrThrow({
    where: { id: card.id },
  });
  await caller().admin.reviewCard({
    id: card.id,
    expectedUpdatedAt: card.updatedAt,
    reviewStatus: "INVALID",
    reviewNote: "Later evidence",
  });
  await expect(
    caller().admin.undoAudit({ id: original.id }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(
    (await db.disciplinaryCard.findUniqueOrThrow({ where: { id: card.id } }))
      .reviewNote,
  ).toBe("Later evidence");
});

it("inactive crew can still view their own patrol history", async () => {
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "CREW", crewStatus: "INACTIVE" },
  });
  await db.patrol.create({ data: { crewUserId: "review-viewer", hours: 0.5 } });
  expect(await caller("VIEWER", "review-viewer").crew.myPatrols()).toHaveLength(
    1,
  );
});

it("image deletion rejects references until website content releases them", async () => {
  const img = await db.homeImage.create({
    data: {
      mimeType: "image/png",
      data: Buffer.from("test"),
      byteSize: 4,
      alt: "Old",
    },
  });
  await db.homeContent.create({
    data: { key: "heroImage", locale: "en", value: img.id },
  });
  await expect(caller().home.deleteImage({ id: img.id })).rejects.toMatchObject(
    { code: "CONFLICT" },
  );
  await caller().home.setImageAlt({ id: img.id, alt: "Corrected description" });
  expect(
    (await db.homeImage.findUniqueOrThrow({ where: { id: img.id } })).alt,
  ).toBe("Corrected description");
  await db.homeContent.deleteMany();
  await caller().home.deleteImage({ id: img.id });
  expect(await db.homeImage.count()).toBe(0);
});

it("translation editor rejects malformed ICU before it can break a page", async () => {
  await expect(
    caller().localization.setString({
      locale: "en",
      key: "common.save",
      value: "{count, plural, one {Incomplete}",
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.messageOverride.count()).toBe(0);
  await caller().localization.setString({
    locale: "en",
    key: "common.save",
    value: "Save Changes",
  });
  expect(await db.messageOverride.count()).toBe(1);
});

it("activity summary includes modern queues without double-counting linked students", async () => {
  await db.tutee.create({
    data: {
      id: "modern-pending",
      englishName: "Modern Pending",
      status: "PENDING",
      intakeTermId: "review-term",
    },
  });
  await db.tutee.create({
    data: {
      id: "legacy-pending",
      englishName: "Legacy Pending",
      status: "PENDING",
      intakeTermId: "review-term",
    },
  });
  const payload = (email: string, englishName: string) => ({
    email,
    englishName,
    preferredContact: email,
    firstChoiceId: "review-subject",
    slotIds: ["review-slot"],
    signatureName: englishName,
    agreed: true,
    policyRevision: "review-revision",
  });
  await db.studentSurvey.createMany({
    data: [
      {
        id: "unverified-survey",
        email: "unverified@example.test",
        intakeTermId: "review-term",
        payload: payload("unverified@example.test", "Unverified Student"),
        policyRevision: "review-revision",
        policySnapshot: [],
        tokenHash: "unverified-token",
        expiresAt: new Date(Date.now() + 60_000),
      },
      {
        id: "confirmed-survey",
        email: "confirmed@example.test",
        intakeTermId: "review-term",
        payload: payload("confirmed@example.test", "Confirmed Student"),
        policyRevision: "review-revision",
        policySnapshot: [],
        tokenHash: "confirmed-token",
        expiresAt: new Date(Date.now() + 60_000),
        confirmedAt: new Date(),
        tuteeId: "modern-pending",
      },
    ],
  });
  await db.studentRequestReview.createMany({
    data: [
      {
        surveyId: "confirmed-survey",
        kind: "SCHEDULE_CONFLICT",
        requestedByUserId: "review-user",
        reason: "Modern review",
      },
      {
        legacyTuteeId: "legacy-pending",
        legacyIntakeTermId: "review-term",
        kind: "SCHEDULE_CONFLICT",
        requestedByUserId: "review-user",
        reason: "Legacy review",
      },
    ],
  });
  await db.studentAppeal.create({
    data: {
      studentId: "review-tutee",
      cardId: "activity-card",
      body: "Please review",
    },
  });
  await db.accountAppeal.create({
    data: { userId: "review-viewer", message: "Please reinstate" },
  });
  await db.translationDraft.create({
    data: {
      authorId: "review-user",
      operation: "localization.setString",
      payload: { locale: "en", key: "activity.test", value: "Draft" },
    },
  });
  await db.approvalRequest.create({
    data: {
      requesterId: "review-user",
      requesterName: "Review Tutor",
      operation: "admin.setTutorStatus",
      payload: {},
      fingerprint: "activity-fingerprint",
      targets: {},
    },
  });

  const summary = await caller().admin.activitySummary();
  expect(summary).toMatchObject({
    unverified: 1,
    // One confirmed survey-first request plus one unrelated legacy pending tutee.
    matching: 2,
    studentReviews: 2,
    studentAppeals: 1,
    accountAppeals: 1,
    translationDrafts: 1,
    approvalRequests: 1,
  });
  expect(summary.linkedTuteeIds).toEqual(["modern-pending"]);
  expect(summary.intakeRows.map((row) => row.id)).toEqual([
    "unverified-survey",
    "confirmed-survey",
  ]);

  await db.user.create({
    data: {
      id: "activity-coordinator",
      email: "activity-coordinator@example.test",
      emailVerifiedAt: new Date(),
      role: "COORDINATOR",
    },
  });
  expect(
    (
      await caller(
        "COORDINATOR",
        "activity-coordinator",
      ).admin.activitySummary()
    ).approvalRequests,
  ).toBeNull();
  await expect(
    caller("VIEWER", "review-viewer").admin.activitySummary(),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("PASS: attendance persists expected service hours and roster", async () => {
  const result = await tutor().tutor.submitAttendance(attendance());
  const row = await db.session.findUniqueOrThrow({
    where: { id: result.id },
    include: { tutees: true },
  });
  expect(row.shCount).toBe(2);
  expect(row.tutees).toHaveLength(1);
  expect(row.month).toBe("2026-09");
});

it("records one combined attendance submission after unchanged-clock pause restoration joins an exact agreed sibling", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-26T00:00:00Z"));
  try {
    await db.programSettings.create({ data: { timeZone: "Asia/Shanghai" } });
    await db.pairing.update({ where: { id: "review-pairing" }, data: { endMin: 975, roomMode: "FIXED" } });
    await db.tutee.create({ data: { id: "restored-peer", englishName: "Synthetic Peer", status: "ACTIVE" } });
    await db.pairingTutee.create({ data: { pairingId: "review-pairing", tuteeId: "restored-peer" } });
    await db.user.create({ data: {
      id: "restoration-learner", email: "restoration-learner@example.test", role: "STUDENT",
      studentId: "review-tutee", tuteeMember: true, emailVerifiedAt: new Date(),
    } });
    await ensureSessionPlanningWindow(db, new Date());
    const original = await db.sessionPlanCohort.findFirstOrThrow({ where: { plan: { tutorId: "review-tutor" }, date: "2026-11-02" } });
    const policy = await db.programCalendarDay.create({ data: {
      date: original.date, endDate: "2026-11-06", reason: "Synthetic pause", schedulingEffect: "PAUSE_REGULAR",
    } });
    // Pinned historical fixture only: production policy writers use DB time.
    await db.programCalendarPolicyRevision.create({ data: {
      date: policy.date, endDate: policy.endDate, schedulingEffect: policy.schedulingEffect,
      active: true, version: policy.version, effectiveAt: new Date(),
    } });
    await ensureSessionPlanningWindow(db, new Date());
    const paused = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } });
    const request = await tutor().sessionPlanning.propose({
      cohortId: original.id, expectedVersion: paused.version, clientKey: randomUUID(),
      scope: "ONE", kind: "RESCHEDULE", tuteeId: "review-tutee",
      date: "2026-11-03", startMin: 950, online: true,
    });
    const pending = await db.sessionPlanningRequest.findUniqueOrThrow({ where: { id: request.id } });
    await caller("STUDENT", "restoration-learner").sessionPlanning.respond({
      requestId: pending.id, offerId: pending.currentOfferId!, expectedVersion: pending.version,
      clientKey: randomUUID(), decision: "REJECT",
      alternative: { date: original.date, startMin: original.startMin, roomId: original.roomId, online: false },
    });
    const counter = await db.sessionPlanningRequest.findUniqueOrThrow({ where: { id: request.id } });
    await tutor().sessionPlanning.respond({
      requestId: counter.id, offerId: counter.currentOfferId!, expectedVersion: counter.version,
      clientKey: randomUUID(), decision: "ACCEPT",
    });
    const agreed = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: { planId_tuteeId: { planId: original.planId, tuteeId: "review-tutee" } },
    });
    expect(agreed.cohortId).not.toBe(original.id);
    const removed = await db.programCalendarDay.update({ where: { date: policy.date }, data: { active: false, version: { increment: 1 } } });
    await db.programCalendarPolicyRevision.create({ data: {
      date: removed.date, endDate: removed.endDate, schedulingEffect: removed.schedulingEffect,
      active: false, version: removed.version, effectiveAt: new Date(),
    } });
    await ensureSessionPlanningWindow(db, new Date());
    const active = await db.sessionPlanCohort.findMany({
      where: { planId: original.planId, date: original.date, status: "SCHEDULED" },
    });
    expect(active.map((row) => row.id)).toEqual([agreed.cohortId]);
    const combined = active[0]!;
    vi.setSystemTime(new Date(original.endsAt.getTime() + 60_000));
    const input = {
      ...attendance(), cohortId: combined.id, expectedCohortVersion: combined.version,
      date: new Date(`${original.date}T00:00:00Z`), startMin: original.startMin, endMin: original.endMin,
      actualRoomId: original.roomId, online: false,
      tutees: ["review-tutee", "restored-peer"].map((tuteeId) => ({ tuteeId, status: "PRESENT" as const })),
    };
    const saved = await tutor().tutor.submitAttendance(input);
    const recorded = await db.session.findMany({ where: { planningCohortId: combined.id }, include: { tutees: true } });
    expect(recorded).toHaveLength(1); // This fixture has one assignment in the combined block.
    expect(recorded[0]?.id).toBe(saved.id);
    expect(recorded[0]?.tutees.map((person) => person.tuteeId).sort()).toEqual(["restored-peer", "review-tutee"]);
    expect(recorded[0]?.tutees.every((person) => person.status === "PRESENT")).toBe(true);
    expect(await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: combined.id } })).toMatchObject({ status: "RECORDED" });
    expect(await tutor().tutor.submitAttendance(input)).toEqual(saved);
    expect(await db.session.count({ where: { planningCohortId: original.id } })).toBe(0);
    expect(await db.sessionPlanCohort.count({ where: { planId: original.planId, date: original.date, status: "SCHEDULED" } })).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("rejects a new omitted-cohort attendance write for a policy-governed paused lesson before creating hours or cards", async () => {
  await db.programCalendarPolicyRevision.create({ data: {
    date: "2026-09-07", endDate: "2026-09-07", schedulingEffect: "PAUSE_REGULAR", active: true,
    version: 1, effectiveAt: new Date("2026-09-01T00:00:00Z"),
  } });
  await expect(tutor().tutor.submitAttendance({ ...attendance(),
    tutees: [{ tuteeId: "review-tutee", status: "UNEXCUSED_ABSENT" }],
  })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.session.count()).toBe(0);
  expect(await db.disciplinaryCard.count()).toBe(0);
});

it("keeps immutable legacy attendance replay valid after historical pause evidence is restored", async () => {
  const input = attendance();
  const saved = await tutor().tutor.submitAttendance(input);
  await db.programCalendarPolicyRevision.create({ data: {
    date: "2026-09-07", endDate: "2026-09-07", schedulingEffect: "PAUSE_REGULAR", active: true,
    version: 1, effectiveAt: new Date("2026-09-01T00:00:00Z"),
  } });
  expect(await tutor().tutor.submitAttendance(input)).toEqual(saved);
  expect(await db.session.count()).toBe(1);
});

it.each(["activation", "equal-start"] as const)("preserves legacy historical attendance for a pause %s at or after lesson start", async (when) => {
  await db.programCalendarPolicyRevision.create({ data: {
    date: "2026-09-07", endDate: "2026-09-07", schedulingEffect: "PAUSE_REGULAR", active: true,
    version: 1, effectiveAt: new Date(when === "equal-start" ? "2026-09-07T07:30:00Z" : "2026-09-08T00:00:00Z"),
  } });
  const saved = await tutor().tutor.submitAttendance(attendance());
  expect(await db.session.findUniqueOrThrow({ where: { id: saved.id } })).toMatchObject({ shCount: 2 });
});

it("does not let a poststart pause reset erase the historical explicit-agreement requirement", async () => {
  await db.programCalendarPolicyRevision.createMany({ data: [
    { date: "2026-09-07", endDate: "2026-09-07", schedulingEffect: "PAUSE_REGULAR", active: true, version: 1, effectiveAt: new Date("2026-09-01T00:00:00Z") },
    { date: "2026-09-07", endDate: "2026-09-07", schedulingEffect: "PAUSE_REGULAR", active: false, version: 2, effectiveAt: new Date("2026-09-08T00:00:00Z") },
  ] });
  await expect(tutor().tutor.submitAttendance(attendance())).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.session.count()).toBe(0);
});

it.each(["EXPLICIT", "TIMEOUT", null])("requires exact affirmative dated evidence for paused attendance, acceptance=%s", async (acceptedBy) => {
  await db.programCalendarPolicyRevision.create({ data: {
    date: "2026-09-07", endDate: "2026-09-07", schedulingEffect: "PAUSE_REGULAR", active: true,
    version: 1, effectiveAt: new Date("2026-09-01T00:00:00Z"),
  } });
  const plan = await db.sessionPlan.create({ data: {
    generationKey: `synthetic-attendance-${randomUUID()}`, tutorId: "review-tutor", termId: "review-term",
    originalDate: "2026-09-07", timeZone: "Asia/Shanghai", sourceFingerprint: "synthetic",
    assignments: { create: { pairingId: "review-pairing", subject: "Review Math", tuteeIds: ["review-tutee"], primary: true } },
  } });
  const clocks = { date: "2026-09-07", startMin: 930, endMin: 975, startsAt: new Date("2026-09-07T07:30:00Z"), endsAt: new Date("2026-09-07T08:15:00Z"), online: true };
  const cohort = await db.sessionPlanCohort.create({ data: { planId: plan.id, ...clocks } });
  await db.sessionPlanParticipant.create({ data: { planId: plan.id, tuteeId: "review-tutee", cohortId: cohort.id, scheduleOverride: true } });
  const request = await db.sessionPlanningRequest.create({ data: { planId: plan.id, cohortId: cohort.id, kind: "RESCHEDULE", scope: "ONE", participantIds: ["review-tutee"], status: "ACCEPTED" } });
  const owner = await db.user.create({ data: { id: "synthetic-paused-tutee", email: "paused-tutee@example.test", role: "STUDENT", tuteeMember: true, studentId: "review-tutee", emailVerifiedAt: new Date() } });
  const offer = await db.sessionPlanningOffer.create({ data: {
    requestId: request.id, sequence: 1, authorKey: "tutor:review-tutor", ...clocks, cutoffAt: clocks.startsAt,
    responses: { create: [
      { actorKey: "tutor:review-tutor", actorUserId: "review-user", state: "ACCEPTED", acceptedBy: "AUTHOR" },
      { actorKey: "tutee:review-tutee", actorUserId: owner.id, state: "ACCEPTED", acceptedBy },
    ] },
  } });
  await db.sessionPlanningRequest.update({ where: { id: request.id }, data: { currentOfferId: offer.id } });
  const action = tutor().tutor.submitAttendance({ ...attendance(), cohortId: cohort.id, expectedCohortVersion: cohort.version, startMin: clocks.startMin, endMin: clocks.endMin, online: true });
  if (acceptedBy === "EXPLICIT") {
    const saved = await action;
    expect(await db.session.findUniqueOrThrow({ where: { id: saved.id } })).toMatchObject({ planningCohortId: cohort.id, durationMin: 45, shFactor: 2, shCount: 2 });
  } else {
    await expect(action).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.session.count()).toBe(0);
  }
});
it("informational no-tutoring ranges preserve attendance, schedules and school-day rules", async () => {
  const before = await db.pairing.findUniqueOrThrow({
    where: { id: "review-pairing" },
  });
  await db.schoolCalendarDay.create({
    data: {
      date: "2026-09-07",
      isSchoolDay: true,
      note: "School remains open",
    },
  });
  await caller().program.setCalendarDay({
    date: "2026-09-06",
    endDate: "2026-09-08",
    reason: "Informational program break",
    expectedVersion: 0,
  });
  // The real tutor attendance mutation must remain available inside a notice range.
  const result = await tutor().tutor.submitAttendance(attendance());
  const recorded = await db.session.findUniqueOrThrow({
    where: { id: result.id },
    include: { tutees: true },
  });
  expect(recorded).toMatchObject({ date: new Date("2026-09-07"), shCount: 2 });
  expect(recorded.tutees).toHaveLength(1);
  expect(
    await db.pairing.findUniqueOrThrow({ where: { id: before.id } }),
  ).toEqual(before);
  expect(
    await db.schoolCalendarDay.findUniqueOrThrow({
      where: { date: "2026-09-07" },
    }),
  ).toMatchObject({
    isSchoolDay: true,
    note: "School remains open",
  });
});
it("attendance rejects future school dates", async () => {
  const schoolTomorrow = new Date(Date.now() + 8 * 60 * 60 * 1000);
  schoolTomorrow.setUTCDate(schoolTomorrow.getUTCDate() + 1);
  await expect(
    tutor().tutor.submitAttendance({
      ...attendance(),
      date: new Date(schoolTomorrow.toISOString().slice(0, 10)),
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.session.count()).toBe(0);
});
it("attendance requires the complete merged roster exactly once", async () => {
  await db.tutee.create({
    data: { id: "second-tutee", englishName: "Second Tutee" },
  });
  await db.pairing.create({
    data: {
      scheduleConfirmed: true,
      id: "second-pairing",
      tutorId: "review-tutor",
      termId: "review-term",
      // Separate students assigned the same subject form a complete combined
      // roster; distinct subjects here would require both assignments per student.
      subject: "Review Math",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 990,
      tutees: { create: { tuteeId: "second-tutee" } },
    },
  });
  const complete = {
    ...attendance(),
    mergePairingIds: ["second-pairing"],
    tutees: [
      { tuteeId: "review-tutee", status: "PRESENT" as const },
      { tuteeId: "second-tutee", status: "PRESENT" as const },
    ],
  };
  const incomplete = await tutor().tutor.submitAttendance({
    ...complete,
    date: new Date("2026-01-12T00:00:00Z"),
    tutees: complete.tutees.slice(0, 1),
  });
  expect(incomplete.shCount).toBe(0);
  expect(
    await db.sessionFlag.findUniqueOrThrow({
      where: { sessionId: incomplete.id },
    }),
  ).toMatchObject({ state: "PENDING", expected: -1 });
  await expect(
    tutor().tutor.submitAttendance({
      ...complete,
      tutees: [complete.tutees[0]!, complete.tutees[0]!],
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  await tutor().tutor.submitAttendance(complete);
  const sessions = await db.session.findMany({
    where: { date: complete.date },
    orderBy: { pairingId: "asc" },
    include: { tutees: true },
  });
  expect(sessions).toHaveLength(2);
  expect(
    sessions
      .flatMap((session) => session.tutees.map((row) => row.tuteeId))
      .sort(),
  ).toEqual(["review-tutee", "second-tutee"].sort());
});
it("PASS: viewer cannot mutate the subject catalog", async () => {
  await expect(
    caller("VIEWER", "review-viewer").admin.createSubject({
      name: "Forbidden",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("PASS: another tutor cannot submit against this pairing", async () => {
  await db.tutor.create({
    data: { id: "other-tutor", englishName: "Other Tutor", status: "ACTIVE" },
  });
  await db.user.create({
    data: {
      id: "review-other-user",
      email: "other@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      tutorId: "other-tutor",
    },
  });
  await expect(
    caller("TUTOR", "review-other-user", "other-tutor").tutor.submitAttendance(
      attendance(),
    ),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
it("F01: inactive tutors must not be allowed to submit attendance", async () => {
  await db.tutor.update({
    where: { id: "review-tutor" },
    data: { status: "ARCHIVED" },
  });
  await expect(
    tutor().tutor.submitAttendance(attendance()),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("F02: retrying an identical attendance submission must not double credit", async () => {
  await tutor().tutor.submitAttendance(attendance());
  try {
    await tutor().tutor.submitAttendance(attendance());
  } catch {}
  expect(await db.session.count()).toBe(1);
});
it("F03: the website tutee update must detach a newly inactive student", async () => {
  await caller().admin.updateTutee({
    id: "review-tutee",
    expectedUpdatedAt: (
      await db.tutee.findUniqueOrThrow({ where: { id: "review-tutee" } })
    ).updatedAt,
    englishName: "Review Student",
    status: "INACTIVE",
    firstChoiceId: "review-subject",
  });
  expect(
    await db.pairingTutee.count({ where: { tuteeId: "review-tutee" } }),
  ).toBe(0);
});
it("F04: historical pairings must not fulfill a new term signup", async () => {
  await db.term.update({
    where: { id: "review-term" },
    data: { active: false },
  });
  const next = await db.term.create({
    data: {
      schoolYear: "26-27",
      quarter: "Q2",
      name: "Review Q2",
      active: true,
    },
  });
  const row = await db.tutee.update({
    where: { id: "review-tutee" },
    data: { status: "PENDING" },
  });
  await caller().admin.assignSignup({
    tuteeId: row.id,
    expectedUpdatedAt: row.updatedAt,
    assignments: [{ subject: "Review Math", tutorId: "review-tutor" }],
  });
  expect(
    await db.pairingTutee.count({
      where: { tuteeId: row.id, pairing: { termId: next.id } },
    }),
  ).toBe(1);
});
it("F05: saving a linked tutor without changing the username should preserve it", async () => {
  await caller().admin.updateTutor({
    id: "review-tutor",
    firstName: "Review",
    lastName: "Tutor",
    username: "reviewtutor",
    email: "review-user@example.test",
    status: "ACTIVE",
    gradeLevel: 10,
  });
  expect(
    (await db.tutor.findUniqueOrThrow({ where: { id: "review-tutor" } }))
      .username,
  ).toBe("reviewtutor");
});
it("F06: a tutor must not claim another roster tutor email without verification", async () => {
  await db.tutor.create({
    data: {
      id: "review-other",
      englishName: "Other Tutor",
      email: "unlinked@example.test",
      status: "ACTIVE",
    },
  });
  await expect(
    tutor().tutor.updateProfile({ email: "unlinked@example.test" }),
  ).rejects.toBeDefined();
});
it("F07: a Shanghai afternoon patrol should detect an afternoon discrepancy", async () => {
  const result = await tutor().tutor.submitAttendance(attendance());
  await db.patrol.create({
    data: {
      crewUserId: "review-head",
      hours: 0.5,
      termId: "review-term",
      observations: {
        create: {
          roomId,
          headcount: "ZERO",
          observedAt: new Date("2026-09-07T16:00:00+08:00"),
        },
      },
    },
  });
  expect((await syncSessionFlag(db, result.id)).flagged).toBe(true);
});
it("F08: a FOUR_PLUS bucket cannot prove an undercount against five students", async () => {
  for (let n = 2; n <= 5; n++) {
    await db.tutee.create({
      data: { id: `review-tutee-${n}`, englishName: `Review ${n}` },
    });
    await db.pairingTutee.create({
      data: { pairingId: "review-pairing", tuteeId: `review-tutee-${n}` },
    });
  }
  const input = attendance();
  for (let n = 2; n <= 5; n++)
    input.tutees.push({ tuteeId: `review-tutee-${n}`, status: "PRESENT" });
  const result = await tutor().tutor.submitAttendance(input);
  await db.patrol.create({
    data: {
      crewUserId: "review-head",
      hours: 0.5,
      observations: {
        create: {
          roomId,
          headcount: "FOUR_PLUS",
          observedAt: new Date("2026-09-07T16:00:00+08:00"),
        },
      },
    },
  });
  expect((await syncSessionFlag(db, result.id)).flagged).toBe(false);
});
it("F09: undoing a card review must reconcile the resulting removal", async () => {
  await db.disciplinaryCard.create({
    data: {
      tuteeId: "review-tutee",
      color: "RED",
      source: "TUTOR",
      reason: "Review 1",
      reviewStatus: "VALID",
    },
  });
  const second = await db.disciplinaryCard.create({
    data: {
      tuteeId: "review-tutee",
      color: "RED",
      source: "TUTOR",
      reason: "Review 2",
      reviewStatus: "PENDING",
    },
  });
  await caller().admin.reviewCard({
    id: second.id,
    reviewStatus: "VALID",
    reviewNote: "Reviewed",
    expectedUpdatedAt: second.updatedAt,
  });
  const log = await db.auditLog.findFirstOrThrow({
    where: { entityId: second.id },
  });
  await expect(caller().admin.undoAudit({ id: log.id })).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
  });
  // Retain coverage of the legacy domain primitive, which has no website entry.
  expect(
    await auditActorScope.run(
      { id: "review-head", name: "Review Head", role: "HEAD" },
      () => audit.applyUndo(log.undoData, db),
    ),
  ).toBe(true);
  const removed = await db.tutee.findUniqueOrThrow({
    where: { id: "review-tutee" },
  });
  expect(removed.status).toBe("ACTIVE");
});
it("F10: rejecting an accepted applicant must not leave their invite usable", async () => {
  let app = await db.tutorApplication.create({
    data: { name: "New Tutor", email: "new@example.test" },
  });
  await db.tutorApplication.update({
    where: { id: app.id },
    data: { status: "ACCEPTED" },
  });
  await db.$transaction((tx) => reconcileApplication(tx, app.id));
  app = await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } });
  await caller().admin.setApplicationStatus({
    id: app.id,
    status: "REJECTED",
    expectedUpdatedAt: app.updatedAt,
  });
  expect(
    await db.registrationCode.count({
      where: {
        applicationId: app.id,
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
    }),
  ).toBe(0);
});
it("PASS: simultaneous signup assignment rejects one stale editor", async () => {
  await db.pairingTutee.deleteMany();
  const row = await db.tutee.update({
    where: { id: "review-tutee" },
    data: { status: "PENDING" },
  });
  const input = {
    tuteeId: row.id,
    expectedUpdatedAt: row.updatedAt,
    assignments: [{ subject: "Review Math", tutorId: "review-tutor" }],
  };
  const result = await Promise.allSettled([
    caller().admin.assignSignup(input),
    caller().admin.assignSignup(input),
  ]);
  expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(await db.pairingTutee.count({ where: { tuteeId: row.id } })).toBe(1);
});
it("PASS: meeting attendance corrections remove their derived deduction", async () => {
  const meeting = await caller().admin.createMeeting({
    title: "Review meeting",
    date: new Date("2026-09-07"),
  });
  await caller().admin.recordMeetingAttendance({
    meetingId: meeting.id,
    entries: [{ tutorId: "review-tutor", status: "UNEXCUSED_ABSENT" }],
  });
  await caller().admin.recordMeetingAttendance({
    meetingId: meeting.id,
    entries: [{ tutorId: "review-tutor", status: "PRESENT" }],
  });
  expect(await db.serviceHourAdjustment.count()).toBe(0);
});
it("F11: two administrators deciding one flag must create only one penalty", async () => {
  const result = await tutor().tutor.submitAttendance(attendance());
  const flag = await db.sessionFlag.create({
    data: {
      sessionId: result.id,
      tutorId: "review-tutor",
      expected: 1,
      observed: 0,
    },
  });
  const outcomes = await Promise.allSettled([
    caller().admin.decideSessionFlag({ flagId: flag.id, action: "PENALIZE" }),
    caller().admin.decideSessionFlag({ flagId: flag.id, action: "PENALIZE" }),
  ]);
  expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
  expect(await db.serviceHourAdjustment.count()).toBe(1);
});
it("F12: a suspended assigned translator must not retain publishing rights", async () => {
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "STUDENT", canTranslate: true, suspendedAt: new Date() },
  });
  await expect(
    caller("VIEWER", "review-viewer").home.createNews({
      title: "Suspended publisher",
      body: "This must not be published",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("F13: viewer audit responses must not expose staff notes inside undo payloads", async () => {
  await db.auditLog.create({
    data: {
      action: "Card reviewed",
      entity: "DisciplinaryCard",
      undoData: {
        kind: "card.review",
        payload: {
          id: "review-card",
          reviewStatus: "VALID",
          reviewNote: "PRIVATE STAFF REASON",
        },
      },
    },
  });
  const response = await caller("VIEWER", "review-viewer").admin.auditLog();
  expect(JSON.stringify(response)).not.toContain("PRIVATE STAFF REASON");
});
it("F14: an existing tutor account can add crew membership using a CREW invite", async () => {
  const row = await db.registrationCode.create({
    data: {
      code: "R2V3W",
      kind: "CREW",
      email: "review-user@example.test",
      pendingEmail: "review-user@example.test",
      emailVerifiedAt: new Date(),
      emailCodeHash: hashCode("EMAIL"),
      emailCodeExpiresAt: new Date("2099-01-01"),
      expiresAt: new Date("2099-01-01"),
    },
  });
  expect(
    (
      await completeRegistration(row, {
        authenticatedUserId: "review-user",
        completionProof: registrationCompletionProof(
          "invitation",
          row.id,
          row.emailCodeHash!,
          row.emailVerifiedAt!,
        ),
        firstName: "Review",
        lastName: "Tutor",
        password,
      })
    ).ok,
  ).toBe(true);
});
it("F15: an unchanged completed registration must not be executable twice", async () => {
  const row = await db.registrationCode.create({
    data: {
      code: "R2V3W",
      kind: "TUTOR",
      tutorId: "review-tutor",
      email: "review-user@example.test",
      pendingEmail: "review-user@example.test",
      emailVerifiedAt: new Date(),
      emailCodeHash: hashCode("EMAIL"),
      emailCodeExpiresAt: new Date("2099-01-01"),
      expiresAt: new Date("2099-01-01"),
    },
  });
  // Two HTTP requests can resolve the same usable row before either consumes it.
  await completeRegistration(row, {
    authenticatedUserId: "review-user",
    completionProof: registrationCompletionProof(
      "invitation",
      row.id,
      row.emailCodeHash!,
      row.emailVerifiedAt!,
    ),
    firstName: "Review",
    lastName: "Tutor",
    password,
  });
  let second;
  try {
    second = await completeRegistration(row, {
      authenticatedUserId: "review-user",
      completionProof: registrationCompletionProof(
        "invitation",
        row.id,
        row.emailCodeHash!,
        row.emailVerifiedAt!,
      ),
      firstName: "Changed",
      lastName: "Again",
      password: "DifferentReviewPassword!",
    });
  } catch {}
  expect(second?.ok).not.toBe(true);
});
it("PASS: signup gate rejects submissions before the configured opening", async () => {
  await db.term.update({
    where: { id: "review-term" },
    data: { signupOpensAt: new Date("2099-01-01") },
  });
  await expect(
    createCaller({
      db,
      session: null,
      headers: new Headers(),
    }).tutee.requestSignup({
      clientKey: randomUUID(),
      expectedTermId: "review-term",
      englishName: "New Student",
      email: "new-student@example.test",
      policyRevision: "test-revision",
      preferredContact: "Review",
      firstChoiceId: "review-subject",
      slotIds: ["review-slot"],
      signatureName: "New Student",
      agreed: true,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
});

it("F16: monthly reports include that month’s meetings and patrols", async () => {
  await caller().admin.createMeeting({
    title: "September meeting",
    date: new Date("2026-09-07"),
    termId: "review-term",
  });
  await db.patrol.create({
    data: {
      crewUserId: "review-head",
      termId: "review-term",
      hours: 0.5,
      createdAt: new Date("2026-09-07"),
    },
  });
  const report = await caller().admin.periodReport({
    month: "2026-09",
    depth: "detailed",
  });
  expect.soft(report.meetings).toHaveLength(1);
  expect.soft(report.crewStats).toHaveLength(1);
});
it("F17: a previous HEAD session cannot transfer leadership a second time", async () => {
  const a = await db.user.create({
    data: { email: "next-head@example.test", role: "ADMIN" },
  });
  const b = await db.user.create({
    data: { email: "third-head@example.test", role: "ADMIN" },
  });
  await caller().admin.transferHead({
    userId: a.id,
    confirmPassword: password,
  });
  try {
    await caller().admin.transferHead({
      userId: b.id,
      confirmPassword: password,
    });
  } catch {}
  expect(await db.user.count({ where: { role: "HEAD" } })).toBe(1);
});
it("F18: attendance must not return an error after silently committing the session", async () => {
  // Simulate an unavailable downstream flag query after the attendance transaction commits.
  const spy = vi
    .spyOn(flags, "syncSessionFlag")
    .mockRejectedValueOnce(new Error("Simulated downstream database outage"));
  let failed = false;
  try {
    await tutor().tutor.submitAttendance(attendance());
  } catch {
    failed = true;
  } finally {
    spy.mockRestore();
  }
  expect({ failed, committed: await db.session.count() }).toEqual({
    failed: true,
    committed: 0,
  });
});
it("F19: announcement deletion undo must retain existing acknowledgements", async () => {
  const a = await db.announcement.create({
    data: {
      title: "Review notice",
      body: "Read me",
      createdById: "review-head",
      audienceRestricted: true,
      recipientTutorIds: ["review-tutor"],
      acks: { create: { userId: "review-user" } },
    },
  });
  await caller().admin.deleteAnnouncement({ id: a.id });
  const log = await db.auditLog.findFirstOrThrow({ where: { entityId: a.id } });
  await expect(caller().admin.undoAudit({ id: log.id })).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
  });
  expect(await audit.applyUndo(log.undoData, db)).toBe(true);
  expect(
    await db.announcementAck.count({ where: { announcementId: a.id } }),
  ).toBe(1);
  expect(
    await db.announcement.findUniqueOrThrow({ where: { id: a.id } }),
  ).toMatchObject({
    audienceRestricted: true,
    recipientTutorIds: ["review-tutor"],
  });
});

it("announcement recipients: snapshots restrict real reads, acknowledgements and notifications", async () => {
  await db.tutor.create({
    data: {
      id: "announcement-other-tutor",
      englishName: "Other Tutor",
      gradeLevel: 12,
    },
  });
  await db.user.createMany({
    data: [
      {
        id: "announcement-other-user",
        email: "announcement-other@example.test",
        emailVerifiedAt: new Date(),
        role: "TUTOR",
        tutorId: "announcement-other-tutor",
      },
      {
        id: "announcement-student",
        email: "announcement-student@example.test",
        emailVerifiedAt: new Date(),
        role: "STUDENT",
      },
    ],
  });
  const post = await caller().admin.createAnnouncement({
    title: "Private grade ten",
    body: "Recipient-only body",
    audience: { mode: "filtered", grades: [10], assignment: "with" },
  });
  expect(post.recipientTutorIds).toEqual(["review-tutor"]);
  expect(await tutor().tutor.myAnnouncements()).toEqual([
    expect.objectContaining({ id: post.id }),
  ]);
  const other = caller(
    "TUTOR",
    "announcement-other-user",
    "announcement-other-tutor",
  );
  expect(await other.tutor.myAnnouncements()).toEqual([]);
  await expect(
    other.tutor.acknowledgeAnnouncement({ announcementId: post.id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await db.announcementAck.count()).toBe(0);
  await tutor().tutor.acknowledgeAnnouncement({ announcementId: post.id });
  const notifications = await db.notification.findMany({
    where: { body: "Recipient-only body" },
    select: { userId: true },
  });
  expect(
    notifications.map((notification) => notification.userId).sort(),
  ).toEqual(["review-user", "review-viewer"]);
  // Changing grades and adding new roster entries after publication does not broaden the audience.
  await db.tutor.update({
    where: { id: "announcement-other-tutor" },
    data: { gradeLevel: 10 },
  });
  await db.tutor.update({
    where: { id: "review-tutor" },
    data: { gradeLevel: 11 },
  });
  expect(await other.tutor.myAnnouncements()).toEqual([]);
  expect(await tutor().tutor.myAnnouncements()).toEqual([
    expect.objectContaining({ id: post.id, acked: true }),
  ]);
  const legacy = await db.announcement.create({
    data: { title: "Historical broadcast", body: "Legacy" },
  });
  expect(await other.tutor.myAnnouncements()).toEqual([
    expect.objectContaining({ id: legacy.id }),
  ]);
});

it("announcement recipients: empty selections fail atomically and active assignment ignores history", async () => {
  const before = await db.notification.count();
  await expect(
    caller().admin.createAnnouncement({
      title: "Empty",
      body: "Body",
      audience: { mode: "specific" },
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.announcement.count()).toBe(0);
  expect(await db.notification.count()).toBe(before);
  await db.tutee.update({
    where: { id: "review-tutee" },
    data: { status: "INACTIVE" },
  });
  const candidates = await caller().admin.announcementCandidates();
  expect(
    candidates.find((candidate) => candidate.id === "review-tutor"),
  ).toMatchObject({ activeTutees: 0 });
  const without = await caller().admin.createAnnouncement({
    title: "Unassigned",
    body: "No active tutees",
    audience: { mode: "filtered", assignment: "without" },
  });
  expect(without.recipientTutorIds).toEqual(["review-tutor"]);
  await db.term.update({
    where: { id: "review-term" },
    data: { active: false },
  });
  await db.tutee.update({
    where: { id: "review-tutee" },
    data: { status: "ACTIVE" },
  });
  expect((await caller().admin.announcementCandidates())[0]!.activeTutees).toBe(
    0,
  );
  await expect(
    caller().admin.createAnnouncement({
      title: "No term",
      body: "Body",
      audience: { mode: "filtered", assignment: "without" },
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
});
it("announcement recipients: coordinator publication waits for review and rejects audience drift", async () => {
  await db.user.create({
    data: {
      id: "announcement-coordinator",
      email: "announcement-coordinator@example.test",
      emailVerifiedAt: new Date(),
      role: "COORDINATOR",
      name: "Coordinator",
    },
  });
  const coordinator = caller("COORDINATOR", "announcement-coordinator");
  await expect(
    coordinator.admin.createAnnouncement({
      title: "Reviewed audience",
      body: "Approval-only text",
      audience: { mode: "filtered", grades: [10] },
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  const proposal = await db.approvalRequest.findFirstOrThrow({
    where: { operation: "admin.createAnnouncement" },
  });
  expect(await db.announcement.count()).toBe(0);
  expect(
    await db.notification.count({ where: { body: "Approval-only text" } }),
  ).toBe(0);
  await db.tutor.create({
    data: {
      id: "announcement-new-tutor",
      englishName: "New recipient",
      gradeLevel: 10,
    },
  });
  await expect(
    caller().approval.decide({
      id: proposal.id,
      approve: true,
      note: "Attempt with changed audience",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.announcement.count()).toBe(0);
  await db.tutor.delete({ where: { id: "announcement-new-tutor" } });
  await caller().approval.decide({
    id: proposal.id,
    approve: true,
    note: "Reviewed unchanged recipients",
  });
  expect(await db.announcement.findFirstOrThrow()).toMatchObject({
    audienceRestricted: true,
    recipientTutorIds: ["review-tutor"],
  });
});

it("F20: suspended viewer cannot read the admin area", async () => {
  await db.user.update({
    where: { id: "review-viewer" },
    data: { suspendedAt: new Date() },
  });
  await expect(
    caller("VIEWER", "review-viewer").admin.subjects(),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("F21: meetings created with the website form must belong to the current term", async () => {
  // The actual website sends only title and date, with no termId.
  const meeting = await caller().admin.createMeeting({
    title: "Website-created meeting",
    date: new Date("2026-09-07"),
  });
  expect(meeting.termId).toBe("review-term");
});

it("parallel attendance retries persist one block and one set of cards", async () => {
  const input = {
    ...attendance(),
    tutees: [{ tuteeId: "review-tutee", status: "UNEXCUSED_ABSENT" as const }],
  };
  const results = await Promise.all([
    tutor().tutor.submitAttendance(input),
    tutor().tutor.submitAttendance(input),
  ]);
  expect(results[0]?.id).toBe(results[1]?.id);
  expect(await db.session.count()).toBe(1);
  expect(await db.disciplinaryCard.count()).toBe(1);
});
it("a changed payload for an existing teaching block must use correction instead of duplicate submission", async () => {
  await tutor().tutor.submitAttendance(attendance());
  await expect(
    tutor().tutor.submitAttendance({
      ...attendance(),
      comments: "Changed after submission",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});
it("stale profile edits do not reactivate a removed tutee", async () => {
  const before = await db.tutee.findUniqueOrThrow({
    where: { id: "review-tutee" },
  });
  await caller().admin.updateTutee({
    id: before.id,
    expectedUpdatedAt: before.updatedAt,
    englishName: before.englishName,
    status: "INACTIVE",
  });
  await expect(
    caller().admin.updateTutee({
      id: before.id,
      expectedUpdatedAt: before.updatedAt,
      englishName: "Corrected name",
      status: "ACTIVE",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: before.id } })).status,
  ).toBe("INACTIVE");
});
it("deleted accounts cannot use an old session", async () => {
  await db.user.delete({ where: { id: "review-viewer" } });
  await expect(
    caller("VIEWER", "review-viewer").admin.subjects(),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});
it("verified email change updates the linked identity once", async () => {
  await db.emailVerificationCode.create({
    data: {
      userId: "review-user",
      purpose: "EMAIL_CHANGE",
      targetEmail: "verified-new@example.test",
      codeHash: hashCode("R2V3W"),
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  expect(await confirmEmailChange("review-user", "WRONG")).toBe(false);
  expect(await confirmEmailChange("review-user", "R2V3W")).toBe(true);
  expect(await confirmEmailChange("review-user", "R2V3W")).toBe(false);
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: "review-user" } })).email,
  ).toBe("verified-new@example.test");
  expect(
    (await db.tutor.findUniqueOrThrow({ where: { id: "review-tutor" } })).email,
  ).toBe("verified-new@example.test");
});
it("verified email change still rejects another roster identity", async () => {
  await db.tutor.create({
    data: { englishName: "Different person", email: "claimed@example.test" },
  });
  await db.emailVerificationCode.create({
    data: {
      userId: "review-user",
      purpose: "EMAIL_CHANGE",
      targetEmail: "claimed@example.test",
      codeHash: hashCode("R2V3W"),
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  await expect(
    confirmEmailChange("review-user", "R2V3W"),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: "review-user" } })).email,
  ).toBe("review-user@example.test");
});
it("fresh configuration initialization is idempotent under concurrent requests", async () => {
  await db.pairingTutee.deleteMany();
  await db.pairing.deleteMany();
  await db.term.deleteMany();
  await Promise.all([
    db.$transaction((tx) => initializeProgram(tx, "26-27", "Q1")),
    db.$transaction((tx) => initializeProgram(tx, "26-27", "Q1")),
  ]);
  expect(await db.term.count({ where: { active: true } })).toBe(1);
  expect(await db.term.count()).toBe(1);
});

// Product-policy integration scenarios run against the same explicitly isolated database.
async function studentAccount(
  id = "student-one",
  studentId: string | null = "review-tutee",
) {
  await db.user.create({
    data: {
      id,
      email: `${id}@example.test`,
      name: id,
      role: "STUDENT",
      studentId,
      tuteeMember: true,
      emailVerifiedAt: new Date(),
      passwordHash: hashPassword(password),
    },
  });
  return caller("STUDENT", id);
}
it("students see only their own attendance and cannot edit management records", async () => {
  const a = await studentAccount();
  const b = await studentAccount("student-two", null);
  await tutor().tutor.submitAttendance(attendance());
  expect((await a.student.me({ page: 0 })).sessions).toHaveLength(1);
  expect((await b.student.me({ page: 0 })).sessions).toHaveLength(0);
  await expect(a.admin.tutees()).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    a.corrections.attendance({ id: "unknown" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("policy updates require renewed consent while preserving the accepted snapshot", async () => {
  const before = await tutor().student.policy({ slug: "tutor-policy" });
  await caller().admin.upsertPolicy({
    slug: "tutor-policy",
    locale: "en",
    title: "Changed",
    body: "New policy",
    version: "2",
  });
  expect(
    (await tutor().student.policy({ slug: "tutor-policy" })).accepted,
  ).toBe(false);
  await expect(
    tutor().tutor.submitAttendance(attendance()),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(
    tutor().student.acceptPolicy({
      slug: "tutor-policy",
      revision: before.revision,
      signature: "Test",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    await db.policyAcceptance.count({ where: { userId: "review-user" } }),
  ).toBe(2);
  const current = await tutor().student.policy({ slug: "tutor-policy" });
  await tutor().student.acceptPolicy({
    slug: "tutor-policy",
    revision: current.revision,
    signature: "Test",
  });
  await tutor().tutor.submitAttendance(attendance());
});
it("private feedback is scoped to the student and staff; sharing can be revoked", async () => {
  const a = await studentAccount();
  const b = await studentAccount("student-two", null);
  const session = await tutor().tutor.submitAttendance(attendance());
  await expect(
    b.student.feedback({ sessionId: session.id, rating: 3, body: "Not mine" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await a.student.feedback({
    sessionId: session.id,
    rating: 3,
    body: "Please slow down",
  });
  await expect(tutor().student.feedbackList({ page: 0 })).rejects.toMatchObject(
    { code: "FORBIDDEN" },
  );
  expect(await caller().student.feedbackList({ page: 0 })).toHaveLength(1);
  await caller().student.setFeedbackSettings({ share: true });
  expect(await tutor().student.feedbackList({ page: 0 })).toHaveLength(1);
  await caller().student.setFeedbackSettings({ share: false });
  await expect(tutor().student.feedbackList({ page: 0 })).rejects.toMatchObject(
    { code: "FORBIDDEN" },
  );
});
it("personal inboxes remain participant-scoped and retries do not duplicate messages or notifications", async () => {
  const a = await studentAccount();
  const b = await studentAccount("student-two", null);
  const msg = {
    recipientId: "student-one",
    disclosureVersion: 1 as const,
    body: "Let's discuss your concern",
    clientKey: crypto.randomUUID(),
  };
  await Promise.all([
    caller().messaging.send(msg),
    caller().messaging.send(msg),
  ]);
  expect(await db.directMessage.count()).toBe(1);
  expect(
    await db.notification.count({ where: { userId: "student-one" } }),
  ).toBe(1);
  expect(await a.messaging.inbox({ page: 0 })).toHaveLength(1);
  expect(await b.messaging.inbox({ page: 0 })).toHaveLength(0);
  await expect(
    b.messaging.send({
      recipientId: "student-one",
      disclosureVersion: 1 as const,
      body: "Hello",
      clientKey: crypto.randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  const row = await db.directMessage.findFirstOrThrow();
  await b.messaging.markRead({ id: row.id });
  expect(
    (await db.directMessage.findUniqueOrThrow({ where: { id: row.id } }))
      .readAt,
  ).toBeNull();
  await a.messaging.markRead({ id: row.id });
  expect(
    (await db.directMessage.findUniqueOrThrow({ where: { id: row.id } }))
      .readAt,
  ).not.toBeNull();
});
it("suspended senders and recipients cannot exchange new messages", async () => {
  const a = await studentAccount();
  await db.user.update({
    where: { id: "student-one" },
    data: { suspendedAt: new Date() },
  });
  await expect(
    a.messaging.send({
      recipientId: "review-head",
      disclosureVersion: 1 as const,
      body: "Hello",
      clientKey: crypto.randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    caller().messaging.send({
      recipientId: "student-one",
      disclosureVersion: 1 as const,
      body: "Hello",
      clientKey: crypto.randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("student appeals only affect their own card and cannot be reviewed twice", async () => {
  const a = await studentAccount();
  const b = await studentAccount("student-two", null);
  const card = await db.disciplinaryCard.create({
    data: {
      tuteeId: "review-tutee",
      color: "RED",
      reviewStatus: "VALID",
      reason: "Test card",
    },
  });
  await expect(
    b.student.appeal({ cardId: card.id, body: "Wrong" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await a.student.appeal({ cardId: card.id, body: "I attended" });
  await expect(
    a.student.appeal({ cardId: card.id, body: "A second explanation" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const row = await db.studentAppeal.findFirstOrThrow();
  const decision = {
    id: row.id,
    expectedUpdatedAt: row.updatedAt,
    overturn: true,
    reason: "Verified original record",
  };
  await caller().student.decideAppeal(decision);
  expect(
    (await db.disciplinaryCard.findUniqueOrThrow({ where: { id: card.id } }))
      .reviewStatus,
  ).toBe("INVALID");
  await expect(
    a.student.appeal({ cardId: card.id, body: "The invalid card" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(caller().student.decideAppeal(decision)).rejects.toMatchObject({
    code: "CONFLICT",
  });
});
it("student support separates pending and resolved appeals with exact totals", async () => {
  await studentAccount();
  await db.studentAppeal.createMany({
    data: [
      ...Array.from({ length: 21 }, (_, i) => ({
        id: `pending-appeal-${i}`,
        studentId: "review-tutee",
        cardId: `pending-card-${i}`,
        body: "Pending appeal",
        state: "PENDING",
      })),
      {
        id: "upheld-appeal",
        studentId: "review-tutee",
        cardId: "upheld-card",
        body: "Upheld appeal",
        state: "UPHELD",
      },
      {
        id: "rejected-appeal",
        studentId: "review-tutee",
        cardId: "rejected-card",
        body: "Rejected appeal",
        state: "REJECTED",
      },
    ],
  });

  const pendingFirst = await caller().student.appeals({
    page: 0,
    state: "PENDING",
  });
  expect(pendingFirst.total).toBe(21);
  expect(pendingFirst.rows).toHaveLength(20);
  expect(pendingFirst.rows.every((row) => row.state === "PENDING")).toBe(true);

  const pendingSecond = await caller().student.appeals({
    page: 1,
    state: "PENDING",
  });
  expect(pendingSecond.total).toBe(21);
  expect(pendingSecond.rows).toHaveLength(1);

  const resolved = await caller().student.appeals({
    page: 0,
    state: "RESOLVED",
  });
  expect(resolved.total).toBe(2);
  expect(resolved.rows).toHaveLength(2);
  expect(resolved.rows.map((row) => row.state).sort()).toEqual([
    "REJECTED",
    "UPHELD",
  ]);
});
it("student card actions detect appeals outside the current appeal-history page", async () => {
  const a = await studentAccount();
  const target = await db.disciplinaryCard.create({
    data: {
      id: "appeal-page-target",
      tuteeId: "review-tutee",
      color: "RED",
      reason: "Target card",
      createdAt: new Date("2026-09-10T08:00:00Z"),
    },
  });
  const fillerCards = Array.from({ length: 20 }, (_, index) => ({
    id: `appeal-page-card-${String(index).padStart(2, "0")}`,
    tuteeId: "review-tutee",
    color: "YELLOW" as const,
    reason: `Filler ${index}`,
    createdAt: new Date("2026-09-09T08:00:00Z"),
  }));
  await db.disciplinaryCard.createMany({ data: fillerCards });
  await db.studentAppeal.createMany({
    data: [
      {
        id: "appeal-page-target-history",
        studentId: "review-tutee",
        cardId: target.id,
        body: "Existing appeal on the older history page",
        createdAt: new Date("2026-09-01T08:00:00Z"),
      },
      ...fillerCards.map((card, index) => ({
        id: `appeal-page-history-${String(index).padStart(2, "0")}`,
        studentId: "review-tutee",
        cardId: card.id,
        body: `Newer appeal ${index}`,
        createdAt: new Date("2026-09-10T09:00:00Z"),
      })),
    ],
  });

  const first = await a.student.me({ page: 0 });
  const targetCard = first.cards.find((card) => card.id === target.id);
  expect(targetCard?.hasExistingAppeal).toBe(true);
  expect(first.appeals.map((appeal) => appeal.cardId)).not.toContain(target.id);
  expect(first.cards.slice(1).map((card) => card.id)).toEqual(
    fillerCards
      .map((card) => card.id)
      .sort()
      .reverse()
      .slice(0, 19),
  );
  expect(first.appeals.map((appeal) => appeal.id)).toEqual(
    Array.from(
      { length: 20 },
      (_, index) =>
        `appeal-page-history-${String(19 - index).padStart(2, "0")}`,
    ),
  );
  expect((await a.student.me({ page: 1 })).appeals[0]?.cardId).toBe(target.id);
});
it("expired disciplinary appeals are rejected", async () => {
  const a = await studentAccount();
  const card = await db.disciplinaryCard.create({
    data: {
      tuteeId: "review-tutee",
      color: "RED",
      createdAt: new Date("2025-01-01"),
    },
  });
  await expect(
    a.student.appeal({ cardId: card.id, body: "Late" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});
it("translator edits stay unpublished until staff approve them", async () => {
  await db.user.update({
    where: { id: "review-user" },
    data: { canTranslate: true },
  });
  const key = "workflows.messages";
  await tutor().localization.setString({
    locale: "en",
    key,
    value: "Private Draft Label",
  });
  expect(await db.messageOverride.count({ where: { key } })).toBe(0);
  const draft = await db.translationDraft.findFirstOrThrow();
  await expect(
    tutor().translationReview.decide({
      id: draft.id,
      approve: true,
      expectedUpdatedAt: draft.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await caller().translationReview.decide({
    id: draft.id,
    approve: true,
    expectedUpdatedAt: draft.updatedAt,
  });
  expect(
    (
      await db.messageOverride.findUniqueOrThrow({
        where: { locale_key: { locale: "en", key } },
      })
    ).value,
  ).toBe("Private Draft Label");
  await expect(
    caller().translationReview.decide({
      id: draft.id,
      approve: true,
      expectedUpdatedAt: draft.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});
it("account.me exposes the live translator capability to the UI", async () => {
  expect((await tutor().account.me()).canTranslate).toBe(false);

  await db.user.update({
    where: { id: "review-user" },
    data: { canTranslate: true },
  });
  expect((await tutor().account.me()).canTranslate).toBe(true);

  await db.user.update({
    where: { id: "review-user" },
    data: { canTranslate: false },
  });
  expect((await tutor().account.me()).canTranslate).toBe(false);
});
it("translators cannot publish or delete landing structures", async () => {
  await db.user.update({
    where: { id: "review-user" },
    data: { canTranslate: true },
  });
  await expect(
    tutor().home.deleteNews({ id: "anything" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await tutor().home.setContent({
    locale: "en",
    key: "heroTitle",
    value: "Draft title",
  });
  expect(await db.homeContent.count()).toBe(0);
  expect(await db.translationDraft.count()).toBe(1);
});
it("management attendance corrections notify HEAD", async () => {
  const session = await tutor().tutor.submitAttendance(attendance());
  const input = await correction(session.id);
  await caller().corrections.correctAttendance(input);
  expect(
    await db.notification.count({
      where: { userId: "review-head", title: "Management corrected a record" },
    }),
  ).toBe(1);
});
it("room overlaps are blocked at the database boundary, including concurrent bookings", async () => {
  const data = {
    tutorId: "review-tutor",
    termId: "review-term",
    roomId,
    subject: "Other",
    scheduleConfirmed: true,
    dayOfWeek: 1,
    startMin: 950,
    endMin: 1000,
  };
  await expect(db.pairing.create({ data })).rejects.toThrow(
    "Room already allocated",
  );
  const concurrent = await Promise.allSettled([
    db.pairing.create({ data: { ...data, startMin: 1000, endMin: 1060 } }),
    db.pairing.create({ data: { ...data, startMin: 1030, endMin: 1090 } }),
  ]);
  expect(concurrent.filter((r) => r.status === "fulfilled")).toHaveLength(1);
});
it("room boundaries and separate terms permit non-overlapping allocations", async () => {
  await db.pairing.create({
    data: {
      scheduleConfirmed: true,
      tutorId: "review-tutor",
      termId: "review-term",
      roomId,
      subject: "Next",
      dayOfWeek: 1,
      startMin: 990,
      endMin: 1050,
    },
  });
  await db.term.create({
    data: {
      id: "next-term",
      schoolYear: "26-27",
      quarter: "Q2",
      name: "Q2",
      active: false,
    },
  });
  await db.pairing.create({
    data: {
      scheduleConfirmed: true,
      tutorId: "review-tutor",
      termId: "next-term",
      roomId,
      subject: "Next",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 990,
    },
  });
});
it("room blackout edits cannot invalidate existing active allocations", async () => {
  await expect(
    db.roomUnavailability.create({
      data: { roomId, dayOfWeek: 1, startMin: 960, endMin: 1020 },
    }),
  ).rejects.toThrow("Room already allocated");
});
it("meeting allowance counts unexcused absences across Q1/Q2 and corrects the threshold", async () => {
  const person = await db.tutor.create({
    data: { englishName: "Meeting Tutor" },
  });
  await db.term.create({
    data: {
      id: "q2-test",
      name: "Q2",
      schoolYear: "26-27",
      quarter: "Q2",
      active: false,
    },
  });
  const meetings = [];
  for (let i = 0; i < 5; i++)
    meetings.push(
      await db.tutorMeeting.create({
        data: {
          title: `Meeting ${i}`,
          date: new Date(`2026-09-${10 + i}T04:00:00Z`),
          termId: i < 3 ? "review-term" : "q2-test",
        },
      }),
    );
  for (const m of meetings)
    await caller().admin.recordMeetingAttendance({
      meetingId: m.id,
      entries: [{ tutorId: person.id, status: "UNEXCUSED_ABSENT" }],
    });
  expect(
    (
      await db.serviceHourAdjustment.aggregate({
        where: { tutorId: person.id },
        _sum: { amount: true },
      })
    )._sum.amount,
  ).toBe(0.5);
  await caller().admin.recordMeetingAttendance({
    meetingId: meetings[0]!.id,
    entries: [{ tutorId: person.id, status: "EXCUSED_ABSENT" }],
  });
  expect(
    (
      await db.serviceHourAdjustment.aggregate({
        where: { tutorId: person.id },
        _sum: { amount: true },
      })
    )._sum.amount,
  ).toBe(0.25);
  await caller().admin.deleteMeeting({ id: meetings[1]!.id });
  expect(
    await db.serviceHourAdjustment.count({ where: { tutorId: person.id } }),
  ).toBe(0);
});
it("meeting excuses close 45 minutes before the meeting", async () => {
  const m = await db.tutorMeeting.create({
    data: {
      title: "Soon",
      date: new Date(Date.now() + 44 * 60000),
      termId: "review-term",
    },
  });
  await expect(
    tutor().tutor.excuseMeeting({ meetingId: m.id, reason: "Class" }),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Too late to excuse — this meeting is within 45 minutes.",
  });
  // After the 1-hour reminder email (50 minutes before start), excusing and
  // cancelling remain available until the 45-minute cutoff.
  await db.tutorMeeting.update({
    where: { id: m.id },
    data: { date: new Date(Date.now() + 50 * 60000) },
  });
  await tutor().tutor.excuseMeeting({ meetingId: m.id, reason: "Class" });
  await tutor().tutor.cancelMeetingExcuse({ meetingId: m.id });
  await tutor().tutor.excuseMeeting({ meetingId: m.id, reason: "Class" });
  await db.tutorMeeting.update({
    where: { id: m.id },
    data: { date: new Date(Date.now() + 44 * 60000) },
  });
  await expect(
    tutor().tutor.cancelMeetingExcuse({ meetingId: m.id }),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Too late to change — this meeting is within 45 minutes.",
  });
});
async function interviewFixture() {
  const panel = [];
  for (let i = 0; i < 3; i++) {
    const person = await db.tutor.create({
      data: { englishName: `Panel ${i}`, status: "ACTIVE" },
    });
    panel.push(person);
    await db.user.create({
      data: {
        id: `panel-user-${i}`,
        email: `panel${i}@example.test`,
        emailVerifiedAt: new Date(),
        role: i === 0 ? "ADMIN" : "TUTOR",
        tutorId: person.id,
      },
    });
  }
  const app = await db.tutorApplication.create({
    data: {
      name: "Candidate",
      email: "candidate@example.test",
      subjectIntents: { create: { subjectId: "review-subject" } },
    },
  });
  await caller().interviewManagement.qualify({
    tutorId: panel[1]!.id,
    subjectId: "review-subject",
    qualified: true,
  });
  await caller().admin.assignInterviewers({
    applicationId: app.id,
    tutorIds: panel.map((p) => p.id),
    headTutorId: panel[0]!.id,
    expectedUpdatedAt: app.updatedAt,
  });
  return { app, panel };
}

/** Successful source receipts matter here; rejected-attempt and read-only retry
 * audit entries remain permitted by the enclosing mutation audit middleware. */
async function interviewCompletionState(
  applicationId: string,
  client: DomainDb = db,
) {
  return {
    application: await client.tutorApplication.findUniqueOrThrow({
      where: { id: applicationId },
      include: {
        interviewers: { orderBy: { tutorId: "asc" } },
        votes: { orderBy: { tutorId: "asc" } },
      },
    }),
    credits: await client.serviceHourAdjustment.findMany({
      orderBy: { id: "asc" },
    }),
    sources: await client.auditLog.findMany({
      where: { entity: "TutorApplication", entityId: applicationId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    proposals: await client.approvalRequest.findMany({
      orderBy: { id: "asc" },
    }),
    notices: await client.notification.findMany({ orderBy: { id: "asc" } }),
    codes: await client.registrationCode.findMany({ orderBy: { id: "asc" } }),
    grants: await client.qualificationGrant.findMany({
      orderBy: [
        { tutorId: "asc" },
        { sourceSubjectId: "asc" },
        { subjectId: "asc" },
      ],
    }),
  };
}

it("interview scheduling rechecks chair authority after concurrent panel replacement", async () => {
  const { app, panel } = await interviewFixture();
  const formerChair = caller("ADMIN", "panel-user-0", panel[0]!.id);
  const interviewAt = new Date("2026-09-15T04:00:00Z");
  let pending: Promise<unknown> | undefined;
  await db
    .$transaction(async (tx) => {
      await lockEntity(tx, `interview:${app.id}`);
      // The row lock also holds the old implementation after its stale authority read,
      // making this regression deterministic without pausing production code.
      await tx.$queryRaw`SELECT id FROM "TutorApplication" WHERE id=${app.id} FOR UPDATE`;
      pending = formerChair.tutor
        .setInterviewTime({ applicationId: app.id, interviewAt })
        .then(
          () => "unexpected success",
          (error: unknown) => error,
        );
      let waiting = false;
      const deadline = Date.now() + 2000;
      while (!waiting && Date.now() < deadline) {
        const [state] = await tx.$queryRaw<
          { waiting: boolean }[]
        >`SELECT EXISTS (
          SELECT 1 FROM pg_locks WHERE NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
      ) AS waiting`;
        waiting = state!.waiting;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      await tx.user.update({
        where: { id: "panel-user-1" },
        data: { role: "ADMIN" },
      });
      const current = await tx.tutorApplication.findUniqueOrThrow({
        where: { id: app.id },
      });
      await databaseScope.run(tx, () =>
        caller().admin.assignInterviewers({
          applicationId: app.id,
          tutorIds: panel.map((person) => person.id),
          headTutorId: panel[1]!.id,
          expectedUpdatedAt: current.updatedAt,
        }),
      );
    })
    .finally(async () => {
      // Always settle the competing request before the next test cleans its fixtures.
      await pending;
    });
  expect(await pending).toMatchObject({ code: "FORBIDDEN" });
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .interviewAt,
  ).toBeNull();
  expect(
    await db.notification.count({ where: { title: "Interview scheduled" } }),
  ).toBe(0);
  await caller("ADMIN", "panel-user-1", panel[1]!.id).tutor.setInterviewTime({
    applicationId: app.id,
    interviewAt,
  });
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .interviewAt,
  ).toEqual(interviewAt);
  expect(
    await db.notification.count({ where: { title: "Interview scheduled" } }),
  ).toBe(2);
});

it.each(["ADMIN", "HEAD", "COORDINATOR", "TUTOR"] as const)(
  "interview scheduling uses the assigned chair's current %s role, while their vote stays available",
  async (role) => {
    const { app, panel } = await interviewFixture();
    await db.user.update({
      where: { id: "panel-user-0" },
      data: { role },
    });
    // Stale elevated session claims must not preserve a demoted chair's controls.
    const chair = caller("HEAD", "panel-user-0", panel[0]!.id);
    const canChair = role === "ADMIN" || role === "HEAD";
    expect((await chair.tutor.myInterviews())[0]).toMatchObject({
      isHead: true,
      canChair,
    });
    await chair.tutor.castInterviewVote({
      applicationId: app.id,
      accept: true,
    });
    const interviewAt = new Date("2026-09-15T04:00:00Z");
    const schedule = chair.tutor.setInterviewTime({
      applicationId: app.id,
      interviewAt,
    });
    if (canChair) {
      await expect(schedule).resolves.toMatchObject({ interviewAt });
    } else {
      await expect(schedule).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(
        (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
          .interviewAt,
      ).toBeNull();
      expect(
        await db.notification.count({
          where: { title: "Interview scheduled" },
        }),
      ).toBe(0);
    }
    expect(await db.interviewVote.count()).toBe(1);
  },
);

it("an eligible chair may schedule while other panel eligibility needs repair", async () => {
  const { app, panel } = await interviewFixture();
  await db.tutor.update({
    where: { id: panel[1]!.id },
    data: { status: "OPTED_OUT" },
  });
  await db.tutorQualification.deleteMany();
  const interviewAt = new Date("2026-09-15T04:00:00Z");
  await expect(
    caller("ADMIN", "panel-user-0", panel[0]!.id).tutor.setInterviewTime({
      applicationId: app.id,
      interviewAt,
    }),
  ).resolves.toMatchObject({ interviewAt });
});

it("interview schedule and panel notices roll back with an enclosing transaction", async () => {
  const { app, panel } = await interviewFixture();
  await expect(
    db.$transaction((tx) =>
      databaseScope.run(tx, async () => {
        await caller(
          "ADMIN",
          "panel-user-0",
          panel[0]!.id,
        ).tutor.setInterviewTime({
          applicationId: app.id,
          interviewAt: new Date("2026-09-15T04:00:00Z"),
        });
        throw new Error("later scheduling failure");
      }),
    ),
  ).rejects.toThrow("later scheduling failure");
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .interviewAt,
  ).toBeNull();
  expect(
    await db.notification.count({ where: { title: "Interview scheduled" } }),
  ).toBe(0);
});

it("interview outcomes cannot bypass the assigned chair", async () => {
  const screened = await db.tutorApplication.create({
    data: { name: "Screened out", email: "screened@example.test" },
  });
  await caller().admin.setApplicationStatus({
    id: screened.id,
    status: "REJECTED",
    expectedUpdatedAt: screened.updatedAt,
  });
  expect(
    (
      await db.tutorApplication.findUniqueOrThrow({
        where: { id: screened.id },
      })
    ).status,
  ).toBe("REJECTED");
  const unscheduled = await db.tutorApplication.create({
    data: { name: "Needs panel", email: "needs-panel@example.test" },
  });
  await expect(
    caller().admin.setApplicationStatus({
      id: unscheduled.id,
      status: "INTERVIEW",
      expectedUpdatedAt: unscheduled.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

  const { app, panel } = await interviewFixture();
  let current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await expect(
    caller().admin.setApplicationStatus({
      id: app.id,
      status: "ACCEPTED",
      expectedUpdatedAt: current.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(
    caller().admin.setApplicationStatus({
      id: app.id,
      status: "REJECTED",
      expectedUpdatedAt: current.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  for (let i = 0; i < 3; i++)
    await caller(
      i === 0 ? "ADMIN" : "TUTOR",
      `panel-user-${i}`,
      panel[i]!.id,
    ).tutor.castInterviewVote({ applicationId: app.id, accept: i !== 2 });
  current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  for (const status of ["ACCEPTED", "REJECTED", "PENDING"] as const)
    await expect(
      caller().admin.setApplicationStatus({
        id: app.id,
        status,
        expectedUpdatedAt: current.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  const chair = caller("ADMIN", "panel-user-0", panel[0]!.id);
  await expect(
    chair.tutor.decideInterview({
      applicationId: app.id,
      accept: false,
      comment: "Override",
      expectedUpdatedAt: current.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    chair.tutor.decideInterview({
      applicationId: app.id,
      accept: true,
      comment: "Majority accepts",
      expectedUpdatedAt: current.updatedAt,
      completion: {
        completedAt: new Date("2026-09-15T04:00:00Z"),
        durationMin: 30,
        attendedTutorIds: panel.map((p) => p.id),
      },
    }),
  ).resolves.toEqual({ ok: true });
  expect(await db.approvalRequest.count()).toBe(0);
  await expect(
    caller("TUTOR", "panel-user-1", panel[1]!.id).tutor.castInterviewVote({
      applicationId: app.id,
      accept: false,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});
it("panel-free applications can be accepted when interviews are disabled", async () => {
  await db.programFeature.upsert({
    where: { key: "INTERVIEWS" },
    create: { key: "INTERVIEWS", enabled: false },
    update: { enabled: false },
  });
  const app = await db.tutorApplication.create({
    data: { name: "Direct candidate", email: "direct@example.test" },
  });
  await caller().admin.setApplicationStatus({
    id: app.id,
    status: "ACCEPTED",
    expectedUpdatedAt: app.updatedAt,
  });
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .status,
  ).toBe("ACCEPTED");
});
it("interview completion awards only attendees, and a correction replaces credits", async () => {
  const { app, panel } = await interviewFixture();
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date(),
    attendedTutorIds: panel.map((p) => p.id),
    reason: "Verified attendance",
  };
  await caller().interviewManagement.complete(input);
  await caller().interviewManagement.complete(input);
  expect(await db.serviceHourAdjustment.count()).toBe(3);
  const recorded = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await caller().interviewManagement.complete({
    ...input,
    durationMin: 45,
    attendedTutorIds: [panel[0]!.id],
    expectedUpdatedAt: recorded.updatedAt,
  });
  const rows = await db.serviceHourAdjustment.findMany();
  expect(rows).toHaveLength(1);
  expect(rows[0]!.amount).toBe(0.75);
});

it("first interview completion still rejects a legacy Coordinator chair", async () => {
  const { app, panel } = await interviewFixture();
  await db.user.update({
    where: { id: "panel-user-0" },
    data: { role: "COORDINATOR" },
  });
  await expect(
    caller().interviewManagement.complete({
      applicationId: app.id,
      durationMin: 30,
      completedAt: new Date("2026-09-15T04:00:00Z"),
      attendedTutorIds: panel.map((person) => person.id),
      reason: "First completion needs a currently eligible chair",
    }),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Select an Admin or Head panelist as chair.",
  });
  expect(await db.serviceHourAdjustment.count()).toBe(0);
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .interviewCompletedAt,
  ).toBeNull();
});

it("historical Coordinator-chair completion corrections preserve decisions, votes and admission", async () => {
  const { app, panel } = await interviewFixture();
  await db.interviewVote.createMany({
    data: panel.map((person) => ({
      applicationId: app.id,
      tutorId: person.id,
      accept: true,
      comment: "Recorded panel recommendation",
    })),
  });
  await db.tutorApplication.update({
    where: { id: app.id },
    data: {
      status: "ACCEPTED",
      decidedByTutorId: panel[0]!.id,
      decidedAt: new Date("2026-09-15T04:30:00Z"),
      decisionComment: "Recorded acceptance",
    },
  });
  await db.$transaction((tx) => reconcileApplication(tx, app.id));
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15T04:30:00Z"),
    attendedTutorIds: panel.map((person) => person.id),
    reason: "Recorded service",
  };
  await caller().interviewManagement.complete(input);
  // The completion predates today's role eligibility. Correcting its hours
  // must retain its exact chair and admission rather than assigning a new panel.
  await db.user.update({
    where: { id: "panel-user-0" },
    data: { role: "COORDINATOR" },
  });
  const readAdmission = () =>
    db.tutorApplication.findUniqueOrThrow({
      where: { id: app.id },
      select: {
        status: true,
        decidedByTutorId: true,
        decidedAt: true,
        decisionComment: true,
        promotedTutorId: true,
        interviewSchoolYear: true,
        interviewQuarter: true,
        interviewers: {
          select: { tutorId: true, isHead: true },
          orderBy: { tutorId: "asc" },
        },
        votes: { orderBy: { tutorId: "asc" } },
      },
    });
  const admission = await readAdmission();
  const invitations = await db.registrationCode.findMany({
    where: { applicationId: app.id },
  });
  const originalCredits = await db.serviceHourAdjustment.findMany({
    orderBy: { id: "asc" },
  });
  const coordinator = caller("COORDINATOR", "panel-user-0", panel[0]!.id);
  await expect(
    coordinator.interviewManagement.complete(input),
  ).resolves.toEqual({
    ok: true,
  });
  expect(await db.approvalRequest.count()).toBe(0);
  expect(
    await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } }),
  ).toEqual(originalCredits);
  const recorded = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  const correction = {
    ...input,
    durationMin: 45,
    attendedTutorIds: [panel[1]!.id],
    expectedUpdatedAt: recorded.updatedAt,
  };
  await expect(
    caller().interviewManagement.complete({
      ...correction,
      expectedUpdatedAt: new Date(0),
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    caller().interviewManagement.complete({
      ...correction,
      attendedTutorIds: ["review-tutor"],
    }),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Attendance must name assigned panelists only.",
  });
  await expect(
    coordinator.interviewManagement.complete(correction),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(
    await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } }),
  ).toEqual(originalCredits);
  const request = await db.approvalRequest.findFirstOrThrow({
    where: { operation: "interviewManagement.complete", state: "PENDING" },
  });
  await caller().approval.decide({
    id: request.id,
    approve: true,
    note: "Corrected historical attendance without changing its admission",
  });
  const correctedCredits = await db.serviceHourAdjustment.findMany({
    orderBy: { id: "asc" },
  });
  expect(correctedCredits).toEqual([
    expect.objectContaining({
      tutorId: panel[1]!.id,
      amount: 0.75,
      schoolYear: admission.interviewSchoolYear,
      quarter: admission.interviewQuarter,
    }),
  ]);
  await expect(
    coordinator.interviewManagement.complete(correction),
  ).resolves.toEqual({ ok: true });
  expect(
    await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } }),
  ).toEqual(correctedCredits);
  expect(await readAdmission()).toEqual(admission);
  expect(
    await db.registrationCode.findMany({ where: { applicationId: app.id } }),
  ).toEqual(invitations);
  expect(
    await db.tutor.findUnique({ where: { id: admission.promotedTutorId! } }),
  ).toMatchObject({ status: "ACTIVE" });
});

it("interview completion rejects stale reviewed evidence but retries identical evidence without replacing credit", async () => {
  const { app, panel } = await interviewFixture();
  const current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15T04:00:00Z"),
    attendedTutorIds: panel.map((p) => p.id),
    reason: "Reviewed completion",
    expectedUpdatedAt: current.updatedAt,
  };
  await caller().interviewManagement.complete(input);
  const credits = await db.serviceHourAdjustment.findMany({
    orderBy: { id: "asc" },
  });
  const recorded = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await caller().interviewManagement.complete(input);
  expect(
    await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } }),
  ).toEqual(credits);
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .updatedAt,
  ).toEqual(recorded.updatedAt);
  await expect(
    caller().interviewManagement.complete({ ...input, durationMin: 45 }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } }),
  ).toEqual(credits);
});

it("Admin lost-response completion retry returns its receipt and a fresh correction applies directly", async () => {
  const { app, panel } = await interviewFixture();
  const current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  const admin = caller("ADMIN", "panel-user-0", panel[0]!.id);
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15T04:00:00Z"),
    attendedTutorIds: panel.map((p) => p.id),
    reason: "Verified attendance",
    expectedUpdatedAt: current.updatedAt,
  };
  await admin.interviewManagement.complete(input);
  const credits = await db.serviceHourAdjustment.findMany({
    orderBy: { id: "asc" },
  });
  await expect(admin.interviewManagement.complete(input)).resolves.toEqual({
    ok: true,
  });
  expect(await db.approvalRequest.count()).toBe(0);
  expect(
    await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } }),
  ).toEqual(credits);
  const recorded = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await admin.interviewManagement.complete({
    ...input,
    durationMin: 45,
    expectedUpdatedAt: recorded.updatedAt,
  });
  expect(await db.approvalRequest.count()).toBe(0);
  const corrected = await db.serviceHourAdjustment.findMany({
    orderBy: { id: "asc" },
  });
  expect(corrected).toHaveLength(credits.length);
  expect(corrected.every((row) => row.amount === 0.75)).toBe(true);
});

it.each(["INITIAL", "ADDITIONAL_SUBJECT", "HIGHER_LEVEL"] as const)(
  "%s recorded completion requires a reviewed version before applying or queuing changes",
  async (type) => {
    const { app, panel } = await interviewFixture();
    if (type !== "INITIAL")
      await db.tutorApplication.update({
        where: { id: app.id },
        data: {
          type,
          requestedTutorId: "review-tutor",
          requestedSubjectId: "review-subject",
          qualificationReason: "Synthetic qualification request",
        },
      });
    await db.user.update({
      where: { id: "review-viewer" },
      data: { role: "COORDINATOR" },
    });
    const admin = caller("ADMIN", "panel-user-0", panel[0]!.id);
    const coordinator = caller("COORDINATOR", "review-viewer");
    const input = {
      applicationId: app.id,
      durationMin: 30,
      completedAt: new Date("2026-09-15T04:00:00Z"),
      attendedTutorIds: panel.map((person) => person.id),
      reason: "Synthetic first completion",
    };
    await caller().interviewManagement.complete(input);
    const reviewed = (
      await caller().interviewManagement.options({
        applicationId: app.id,
        completion: "ALL",
      })
    ).applications.rows[0]!;
    const changed = {
      ...input,
      durationMin: 45,
      attendedTutorIds: [panel[1]!.id],
    };
    // A distinct persisted manager commits newer evidence after the earlier read.
    await admin.interviewManagement.complete({
      ...input,
      durationMin: 60,
      completedAt: new Date("2026-10-01T04:00:00Z"),
      attendedTutorIds: [panel[0]!.id],
      expectedUpdatedAt: reviewed.updatedAt,
    });
    const winner = await interviewCompletionState(app.id);
    for (const actor of [caller(), admin, coordinator]) {
      for (const payload of [
        changed,
        { ...changed, expectedUpdatedAt: reviewed.updatedAt },
      ]) {
        await expect(
          actor.interviewManagement.complete(payload),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await interviewCompletionState(app.id)).toEqual(winner);
      }
    }
    const reloaded = (
      await coordinator.interviewManagement.options({
        applicationId: app.id,
        completion: "ALL",
      })
    ).applications.rows[0]!;
    await expect(
      coordinator.interviewManagement.complete({
        ...changed,
        expectedUpdatedAt: reloaded.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect((await interviewCompletionState(app.id)).credits).toEqual(
      winner.credits,
    );
    const request = await db.approvalRequest.findFirstOrThrow({
      where: { operation: "interviewManagement.complete", state: "PENDING" },
    });
    await admin.approval.decide({
      id: request.id,
      approve: true,
      note: "Reviewed fresh synthetic evidence",
    });
    const applied = await interviewCompletionState(app.id);
    expect(applied.application).toMatchObject({
      type,
      interviewCompletedAt: input.completedAt,
      interviewDurationMin: 45,
      interviewSchoolYear: winner.application.interviewSchoolYear,
      interviewQuarter: winner.application.interviewQuarter,
      status: winner.application.status,
    });
    expect(applied.credits).toEqual([
      expect.objectContaining({ tutorId: panel[1]!.id, amount: 0.75 }),
    ]);
    expect(applied.codes).toEqual(winner.codes);
    expect(applied.grants).toEqual(winner.grants);
  },
);

it.each(["cancel", "reject"] as const)(
  "versionless recorded completion proposals remain actionable after a failed approval: %s",
  async (resolution) => {
    const { app, panel } = await interviewFixture();
    await db.user.update({
      where: { id: "review-viewer" },
      data: { role: "COORDINATOR" },
    });
    const reviewer = caller();
    const coordinator = caller("COORDINATOR", "review-viewer");
    const first = {
      applicationId: app.id,
      durationMin: 30,
      completedAt: new Date("2026-09-15T04:00:00Z"),
      attendedTutorIds: panel.map((person) => person.id),
      reason: "Synthetic completed interview",
    };
    await reviewer.interviewManagement.complete(first);
    const recorded = await interviewCompletionState(app.id);
    const correction = { ...first, durationMin: 45 };
    await expect(
      coordinator.interviewManagement.complete({
        ...correction,
        expectedUpdatedAt: recorded.application.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const request = await db.approvalRequest.findFirstOrThrow({
      where: { operation: "interviewManagement.complete", state: "PENDING" },
    });
    // Recreate a serialized proposal stored before the reviewed-version rule.
    await db.approvalRequest.update({
      where: { id: request.id },
      data: {
        payload: await parseProposal("interviewManagement.complete", correction),
      },
    });
    await expect(
      reviewer.approval.decide({
        id: request.id,
        approve: true,
        note: "Synthetic review of an older proposal",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      await db.approvalRequest.findUniqueOrThrow({ where: { id: request.id } }),
    ).toMatchObject({ state: "PENDING" });

    if (resolution === "cancel") {
      await coordinator.approval.cancel({ id: request.id });
    } else {
      await reviewer.approval.decide({
        id: request.id,
        approve: false,
        note: "Request a correction reviewed against current evidence",
      });
    }
    expect(
      await db.approvalRequest.findUniqueOrThrow({ where: { id: request.id } }),
    ).toMatchObject({ state: resolution === "cancel" ? "CANCELLED" : "REJECTED" });
    const after = await interviewCompletionState(app.id);
    expect(after.application).toEqual(recorded.application);
    expect(after.credits).toEqual(recorded.credits);
  },
);


it("tokenless exact interview receipts remain read-only for Head, Admin and Coordinator", async () => {
  const { app, panel } = await interviewFixture();
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "COORDINATOR" },
  });
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15T04:00:00Z"),
    attendedTutorIds: panel.map((person) => person.id),
    reason: "Synthetic exact receipt",
  };
  const reviewed = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await caller().interviewManagement.complete(input);
  const recorded = await interviewCompletionState(app.id);
  for (const actor of [
    caller(),
    caller("ADMIN", "panel-user-0", panel[0]!.id),
    caller("COORDINATOR", "review-viewer"),
  ]) {
    for (const payload of [
      input,
      { ...input, expectedUpdatedAt: reviewed.updatedAt },
    ]) {
      await expect(
        actor.interviewManagement.complete(payload),
      ).resolves.toEqual({ ok: true });
      expect(await interviewCompletionState(app.id)).toEqual(recorded);
    }
  }
});

it("matching interview fields with a missing credit require a version and never grant Coordinator receipt authority", async () => {
  const { app, panel } = await interviewFixture();
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15T04:00:00Z"),
    attendedTutorIds: panel.map((person) => person.id),
    reason: "Synthetic incomplete credit ledger",
  };
  await caller().interviewManagement.complete(input);
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "COORDINATOR" },
  });
  await db.serviceHourAdjustment.delete({
    where: { id: interviewHoursId(app.id, panel[0]!.id) },
  });
  const before = await interviewCompletionState(app.id);
  for (const actor of [caller(), caller("COORDINATOR", "review-viewer")]) {
    await expect(
      actor.interviewManagement.complete(input),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await interviewCompletionState(app.id)).toEqual(before);
  }
});

it("interview correction preflight keeps nonmanagement and suspended callers behind their role boundary", async () => {
  const { app, panel } = await interviewFixture();
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15T04:00:00Z"),
    attendedTutorIds: panel.map((person) => person.id),
    reason: "Synthetic unauthorized correction",
  };
  await caller().interviewManagement.complete(input);
  const before = await interviewCompletionState(app.id);
  for (const role of ["VIEWER", "TUTOR", "STUDENT", "CREW"] as const) {
    await db.user.update({ where: { id: "review-viewer" }, data: { role } });
    await expect(
      caller(role, "review-viewer").interviewManagement.complete({
        ...input,
        durationMin: 45,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await interviewCompletionState(app.id)).toEqual(before);
  }
  await db.user.update({
    where: { id: "panel-user-0" },
    data: { suspendedAt: new Date() },
  });
  await expect(
    caller("ADMIN", "panel-user-0", panel[0]!.id).interviewManagement.complete({
      ...input,
      durationMin: 45,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await interviewCompletionState(app.id)).toEqual(before);
});

it("Coordinator completion proposals deduplicate, replay on approval, and retry as exact receipts", async () => {
  const { app, panel } = await interviewFixture();
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "COORDINATOR" },
  });
  const coordinator = caller("COORDINATOR", "review-viewer");
  // Legacy tokenless first completion can still be proposed and later recovered.
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15T04:00:00Z"),
    attendedTutorIds: panel.map((p) => p.id),
    reason: "Coordinator checked attendance",
  };
  for (let attempt = 0; attempt < 2; attempt++)
    await expect(
      coordinator.interviewManagement.complete(input),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.serviceHourAdjustment.count()).toBe(0);
  expect(await db.approvalRequest.count()).toBe(1);
  const request = await db.approvalRequest.findFirstOrThrow({
    where: { operation: "interviewManagement.complete", state: "PENDING" },
  });
  await caller().approval.decide({
    id: request.id,
    approve: true,
    note: "Reviewed original completion evidence",
  });
  const credits = await db.serviceHourAdjustment.findMany({
    orderBy: { id: "asc" },
  });
  expect(credits).toHaveLength(3);
  await expect(
    coordinator.interviewManagement.complete(input),
  ).resolves.toEqual({ ok: true });
  expect(await db.approvalRequest.count()).toBe(1);
  expect(
    await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } }),
  ).toEqual(credits);
  const approvedRequest = await db.approvalRequest.findUniqueOrThrow({
    where: { id: request.id },
  });
  const sourceEvidence = await db.auditLog.findMany({
    where: { entityId: app.id, operation: "interviewService.record" },
    orderBy: { id: "asc" },
  });
  // A deleted credit corrupts the approved source ledger even if every form
  // field matches. It is neither an applied receipt nor a new correction proposal.
  await db.serviceHourAdjustment.delete({ where: { id: credits[0]!.id } });
  const recorded = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await expect(
    coordinator.interviewManagement.complete({
      ...input,
      expectedUpdatedAt: recorded.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.serviceHourAdjustment.count()).toBe(2);
  expect(
    await db.approvalRequest.count({
      where: { operation: "interviewManagement.complete", state: "PENDING" },
    }),
  ).toBe(0);
  expect(
    await db.approvalRequest.findUniqueOrThrow({
      where: { id: request.id },
    }),
  ).toEqual(approvedRequest);
  expect(await db.approvalRequest.count()).toBe(1);
  expect(
    await db.auditLog.findMany({
      where: { entityId: app.id, operation: "interviewService.record" },
      orderBy: { id: "asc" },
    }),
  ).toEqual(sourceEvidence);
  expect(
    await db.tutorApplication.findUniqueOrThrow({
      where: { id: app.id },
    }),
  ).toEqual(recorded);
});

it("Coordinator receipt retry cannot overwrite a correction committed while it waits for the source lock", async () => {
  const { app, panel } = await interviewFixture();
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "COORDINATOR" },
  });
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15T04:00:00Z"),
    attendedTutorIds: panel.map((p) => p.id),
    reason: "Verified attendance",
  };
  await caller().interviewManagement.complete(input);
  const recorded = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  let pending: Promise<unknown> | undefined;
  let winningEvidence: { application: unknown; credits: unknown } | undefined;
  await db
    .$transaction(async (tx) => {
      // Model a legal production writer: it owns namespace before application.
      // Holding application first would deadlock with the retry's namespace fence.
      await lockUsernameNamespace(tx);
      await lockEntity(tx, `interview:${app.id}`);
      await tx.$queryRaw`SELECT id FROM "TutorApplication" WHERE id=${app.id} FOR UPDATE`;
      pending = caller("COORDINATOR", "review-viewer")
        .interviewManagement.complete(input)
        .then(
          () => "unexpected success",
          (error: unknown) => error,
        );
      let waiting = false;
      const deadline = Date.now() + 2000;
      while (!waiting && Date.now() < deadline) {
        const [state] = await tx.$queryRaw<
          { waiting: boolean }[]
        >`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
        waiting = state!.waiting;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      await databaseScope.run(tx, () =>
        caller().interviewManagement.complete({
          ...input,
          durationMin: 45,
          reason: "Head reviewed correction",
          expectedUpdatedAt: recorded.updatedAt,
        }),
      );
      winningEvidence = {
        application: await tx.tutorApplication.findUniqueOrThrow({
          where: { id: app.id },
        }),
        credits: await tx.serviceHourAdjustment.findMany({
          orderBy: { id: "asc" },
        }),
      };
    })
    .finally(async () => {
      await pending;
    });
  expect(await pending).toMatchObject({ code: "CONFLICT" });
  expect(
    await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }),
  ).toEqual(winningEvidence?.application);
  expect(
    await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } }),
  ).toEqual(winningEvidence?.credits);
  expect(await db.serviceHourAdjustment.count()).toBe(panel.length);
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .interviewDurationMin,
  ).toBe(45);
  expect(
    (await db.serviceHourAdjustment.findMany()).every(
      (row) => row.amount === 0.75,
    ),
  ).toBe(true);
  expect(await db.approvalRequest.count()).toBe(0);
});

it.each(["first changed", "first exact", "recorded changed"] as const)(
  "Coordinator interview proposal rechecks %s evidence after waiting for the source lock",
  async (scenario) => {
    const { app, panel } = await interviewFixture();
    await db.user.update({
      where: { id: "review-viewer" },
      data: { role: "COORDINATOR" },
    });
    const input = {
      applicationId: app.id,
      durationMin: 30,
      completedAt: new Date("2026-09-15T04:00:00Z"),
      attendedTutorIds: panel.map((person) => person.id),
      reason: "Synthetic Coordinator source-lock race",
    };
    if (scenario === "recorded changed")
      await caller().interviewManagement.complete(input);
    const current = await db.tutorApplication.findUniqueOrThrow({
      where: { id: app.id },
    });
    const proposed =
      scenario === "recorded changed"
        ? { ...input, durationMin: 60, expectedUpdatedAt: current.updatedAt }
        : input;
    let pending: Promise<unknown> | undefined;
    let winner:
      | Awaited<ReturnType<typeof interviewCompletionState>>
      | undefined;
    await db
      .$transaction(async (tx) => {
        // Match the writer's namespace-before-application lock order.
        await lockUsernameNamespace(tx);
        await lockEntity(tx, `interview:${app.id}`);
        await tx.$queryRaw`SELECT id FROM "TutorApplication" WHERE id=${app.id} FOR UPDATE`;
        pending = caller("COORDINATOR", "review-viewer")
          .interviewManagement.complete(proposed)
          .then(
            () => "unexpected proposal admission",
            (error: unknown) => error,
          );
        let waiting = false;
        const deadline = Date.now() + 2000;
        while (!waiting && Date.now() < deadline) {
          const [state] = await tx.$queryRaw<
            { waiting: boolean }[]
          >`SELECT EXISTS (
          SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        ) AS waiting`;
          waiting = state!.waiting;
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(waiting).toBe(true);
        await databaseScope.run(tx, () =>
          caller().interviewManagement.complete({
            ...input,
            durationMin: scenario === "first exact" ? 30 : 45,
            expectedUpdatedAt: current.updatedAt,
          }),
        );
        winner = await interviewCompletionState(app.id, tx);
      })
      .finally(async () => {
        // Settle the competing request before another case resets its fixtures.
        await pending;
      });
    expect(await pending).toMatchObject({ code: "CONFLICT" });
    expect(await interviewCompletionState(app.id)).toEqual(winner);
    expect(await db.approvalRequest.count()).toBe(0);
  },
);

it("concurrent interview completion creates one credit set and a retry preserves the winning evidence", async () => {
  const { app, panel } = await interviewFixture();
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15T04:00:00Z"),
    attendedTutorIds: panel.map((p) => p.id),
    reason: "Concurrent reviewed completion",
  };
  const results = await Promise.allSettled([
    caller().interviewManagement.complete(input),
    caller().interviewManagement.complete(input),
  ]);
  expect(results.some((result) => result.status === "fulfilled")).toBe(true);
  // Serializable authority snapshots may reject a contender; a fresh identical retry
  // must always be safe and must not rebuild the winner's original credit rows.
  const credits = await db.serviceHourAdjustment.findMany({
    orderBy: { id: "asc" },
  });
  expect(credits).toHaveLength(3);
  await caller().interviewManagement.complete(input);
  expect(
    await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } }),
  ).toEqual(credits);
});

it("concurrent different tokenless first completions cannot replace the winning interview service", async () => {
  const { app, panel } = await interviewFixture();
  const input = {
    applicationId: app.id,
    completedAt: new Date("2026-09-15T04:00:00Z"),
    attendedTutorIds: panel.map((person) => person.id),
    reason: "Synthetic competing first completion",
  };
  const results = await Promise.allSettled([
    caller().interviewManagement.complete({ ...input, durationMin: 30 }),
    caller("ADMIN", "panel-user-0", panel[0]!.id).interviewManagement.complete({
      ...input,
      durationMin: 45,
    }),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")).toMatchObject({
    reason: { code: "CONFLICT" },
  });
  const winner = await interviewCompletionState(app.id);
  expect([30, 45]).toContain(winner.application.interviewDurationMin);
  expect(winner.credits).toHaveLength(panel.length);
  expect(
    winner.credits.every(
      (row) => row.amount === winner.application.interviewDurationMin! / 60,
    ),
  ).toBe(true);
  expect(
    winner.sources.filter((row) =>
      row.action.startsWith("Recorded interview hours:"),
    ),
  ).toHaveLength(1);
  expect(winner.proposals).toEqual([]);
});

it("interview corrections and panel replacement preserve manual and prefix-neighbor source credits", async () => {
  const { app, panel } = await interviewFixture();
  const neighborId = `${app.id}_neighbor`;
  await db.tutorApplication.create({
    data: {
      id: neighborId,
      name: "Other interview",
      email: "other-interview@example.test",
      status: "INTERVIEW",
    },
  });
  const preserved = await db.serviceHourAdjustment.createManyAndReturn({
    data: [
      {
        id: interviewHoursId(neighborId, panel[0]!.id),
        tutorId: panel[0]!.id,
        month: "2026-09",
        schoolYear: "26-27",
        quarter: "Q1",
        type: "EXTRA",
        amount: 2,
        reason: INTERVIEW_HOURS_REASON,
      },
      {
        id: `interview_${app.id}_manual`,
        tutorId: panel[0]!.id,
        month: "2026-09",
        schoolYear: "26-27",
        quarter: "Q1",
        type: "EXTRA",
        amount: 1,
        reason: "Manual staff correction",
      },
    ],
  });
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15T04:00:00Z"),
    attendedTutorIds: panel.map((p) => p.id),
    reason: "Verified",
  };
  await caller().interviewManagement.complete(input);
  const recorded = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await caller().interviewManagement.complete({
    ...input,
    durationMin: 45,
    attendedTutorIds: [panel[0]!.id],
    expectedUpdatedAt: recorded.updatedAt,
  });
  const current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await caller().admin.assignInterviewers({
    applicationId: app.id,
    tutorIds: panel.map((p) => p.id),
    headTutorId: panel[0]!.id,
    expectedUpdatedAt: current.updatedAt,
  });
  expect(
    await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } }),
  ).toEqual(preserved.sort((a, b) => a.id.localeCompare(b.id)));
});

it("interview completion refuses deterministic identifier collisions without changing evidence", async () => {
  const { app, panel } = await interviewFixture();
  const existing = await db.serviceHourAdjustment.create({
    data: {
      id: interviewHoursId(app.id, panel[0]!.id),
      tutorId: "review-tutor",
      month: "2026-09",
      schoolYear: "26-27",
      quarter: "Q1",
      type: "EXTRA",
      amount: 4,
      reason: "Manual credit owns this ID",
    },
  });
  await expect(
    caller().interviewManagement.complete({
      applicationId: app.id,
      durationMin: 30,
      completedAt: new Date("2026-09-15"),
      attendedTutorIds: panel.map((p) => p.id),
      reason: "Verified",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.serviceHourAdjustment.findMany()).toEqual([existing]);
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .interviewCompletedAt,
  ).toBeNull();
});

it("Admin-reviewed Coordinator interview correction retains original period and exposes pending completion without live changes", async () => {
  const { app, panel } = await interviewFixture();
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15T04:00:00Z"),
    attendedTutorIds: panel.map((p) => p.id),
    reason: "Verified",
  };
  await caller().interviewManagement.complete(input);
  await db.term.update({
    where: { id: "review-term" },
    data: { active: false },
  });
  await db.term.create({
    data: {
      name: "Later quarter",
      schoolYear: "26-27",
      quarter: "Q2",
      active: true,
    },
  });
  const current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  const correction = {
    ...input,
    durationMin: 45,
    attendedTutorIds: [panel[0]!.id],
    expectedUpdatedAt: current.updatedAt,
  };
  await db.user.update({
    where: { id: "review-viewer" },
    data: { role: "COORDINATOR" },
  });
  await expect(
    caller("COORDINATOR", "review-viewer").interviewManagement.complete(
      correction,
    ),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.serviceHourAdjustment.count()).toBe(3);
  const summary = (
    await caller().interviewManagement.options({ completion: "COMPLETED" })
  ).applications.rows.find((row) => row.id === app.id)!;
  expect(summary).toMatchObject({
    pendingCompletion: true,
    pendingDecision: false,
    interviewDurationMin: 30,
  });
  const request = await db.approvalRequest.findFirstOrThrow({
    where: { operation: "interviewManagement.complete", state: "PENDING" },
  });
  await caller("ADMIN", "panel-user-0", panel[0]!.id).approval.decide({
    id: request.id,
    approve: true,
    note: "Checked original interview evidence",
  });
  expect(await db.serviceHourAdjustment.findMany()).toEqual([
    expect.objectContaining({
      tutorId: panel[0]!.id,
      amount: 0.75,
      schoolYear: "26-27",
      quarter: "Q1",
    }),
  ]);
});

it("recalled interview completion is rejected and completion rolls back with its transaction", async () => {
  const { app, panel } = await interviewFixture();
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15"),
    attendedTutorIds: panel.map((p) => p.id),
    reason: "Verified",
  };
  const recalled = await db.tutorApplication.create({
    data: {
      name: "Recalled qualification",
      email: "recalled-qualification@example.test",
      type: "HIGHER_LEVEL",
      status: "RECALLED",
      requestedTutorId: "review-tutor",
      requestedSubjectId: "review-subject",
      qualificationReason: "Historical request evidence",
      recalledAt: new Date(),
      recalledById: "review-head",
    },
  });
  await expect(
    caller().interviewManagement.complete({
      ...input,
      applicationId: recalled.id,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(await db.serviceHourAdjustment.count()).toBe(0);
  await expect(
    db.$transaction((tx) =>
      databaseScope.run(tx, async () => {
        await caller().interviewManagement.complete(input);
        throw new Error("later completion failure");
      }),
    ),
  ).rejects.toThrow("later completion failure");
  expect(await db.serviceHourAdjustment.count()).toBe(0);
  expect(
    await db.interviewAssignment.count({
      where: { applicationId: app.id, attended: true },
    }),
  ).toBe(0);
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .interviewCompletedAt,
  ).toBeNull();
});

it("chair acceptance preserves recorded service and ordinary tutors see only their actual credit", async () => {
  const { app, panel } = await interviewFixture();
  await caller().interviewManagement.complete({
    applicationId: app.id,
    durationMin: 45,
    completedAt: new Date("2026-09-15"),
    attendedTutorIds: [panel[1]!.id],
    reason: "Recorded attendance",
  });
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .status,
  ).toBe("INTERVIEW");
  expect(await db.registrationCode.count()).toBe(0);
  for (let i = 0; i < 3; i++)
    await caller(
      i === 0 ? "ADMIN" : "TUTOR",
      `panel-user-${i}`,
      panel[i]!.id,
    ).tutor.castInterviewVote({ applicationId: app.id, accept: true });
  const current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await expect(
    caller("ADMIN", "panel-user-0", panel[0]!.id).tutor.decideInterview({
      applicationId: app.id,
      accept: true,
      comment: "All panelists recommend acceptance",
      expectedUpdatedAt: current.updatedAt,
      completion: {
        completedAt: new Date("2026-09-15"),
        durationMin: 45,
        attendedTutorIds: [panel[1]!.id],
      },
    }),
  ).resolves.toEqual({ ok: true });
  const pending = (
    await caller().interviewManagement.options({
      completion: "ALL",
      applicationId: app.id,
    })
  ).applications.rows;
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({
    pendingDecision: false,
    registration: { state: "codeActive" },
  });
  const ordinary = await caller(
    "TUTOR",
    "panel-user-1",
    panel[1]!.id,
  ).tutor.myInterviews();
  expect(ordinary[0]).toMatchObject({
    interviewDurationMin: 45,
    interviewCompletedAt: new Date("2026-09-15"),
    myAwardedHours: 0.75,
    pendingDecision: false,
  });
  expect(ordinary[0]).not.toHaveProperty("registration");
  expect(ordinary[0]).not.toHaveProperty("promotedTutorId");
  expect(
    (
      await caller("TUTOR", "panel-user-2", panel[2]!.id).tutor.myInterviews()
    )[0]?.myAwardedHours,
  ).toBe(0);
  expect(await tutor().tutor.myInterviews()).toEqual([]);
  expect(await db.approvalRequest.count()).toBe(0);
  const accepted = (
    await caller().interviewManagement.options({
      completion: "ALL",
      applicationId: app.id,
    })
  ).applications.rows[0]!;
  expect(accepted).toMatchObject({
    status: "ACCEPTED",
    interviewDurationMin: 45,
    pendingDecision: false,
    registration: { state: "codeActive" },
  });
  expect(await db.serviceHourAdjustment.count()).toBe(1);
  const code = await db.registrationCode.findFirstOrThrow({
    where: { applicationId: app.id },
  });
  expect(accepted.registration.href).toBe(
    `/admin/registration-codes#registration-code-${code.id}`,
  );
  // The DTO exposes only a registration status/href, never the numeric secret.
  // Substring checks can confuse an incidental ID/date fragment with a code leak.
  expect(accepted.registration).toEqual({
    state: "codeActive",
    href: `/admin/registration-codes#registration-code-${code.id}`,
  });
  expectNoCodeSecrets(accepted, [code.code!]);
});

it.each(["ACCEPTED", "REJECTED"] as const)(
  "%s before completion preserves admission and invitation state while selected attendees earn hours",
  async (status) => {
    const { app, panel } = await interviewFixture();
    await db.tutorApplication.update({
      where: { id: app.id },
      data: { status },
    });
    await db.$transaction((tx) => reconcileApplication(tx, app.id));
    await db.$transaction((tx) => reconcileApplication(tx, app.id));
    const invitations = await db.registrationCode.findMany({
      where: { applicationId: app.id },
    });
    expect(invitations).toHaveLength(status === "ACCEPTED" ? 1 : 0);
    await caller().interviewManagement.complete({
      applicationId: app.id,
      durationMin: 30,
      completedAt: new Date("2026-09-15"),
      attendedTutorIds: [panel[1]!.id],
      reason: "Actual attendance independent of decision",
    });
    expect(
      await db.registrationCode.findMany({ where: { applicationId: app.id } }),
    ).toEqual(invitations);
    expect(
      (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
        .status,
    ).toBe(status);
    expect(await db.serviceHourAdjustment.findMany()).toEqual([
      expect.objectContaining({ tutorId: panel[1]!.id, amount: 0.5 }),
    ]);
  },
);

it("application setup links recover exact legacy provenance without guessing, provisioning or exposing it to observers", async () => {
  const app = await db.tutorApplication.create({
    data: {
      name: "Legacy accepted applicant",
      email: "legacy-applicant@example.test",
      status: "ACCEPTED",
      decisionComment: "Retained acceptance evidence for a legacy application",
    },
  });
  const unrelated = await db.tutorApplication.create({
    data: { name: app.name, email: app.email },
  });
  const otherTutor = await db.tutor.create({
    data: { englishName: app.name },
  });
  const read = async () =>
    (await caller().admin.tutorApplications()).find(
      (row) => row.id === app.id,
    )!;
  const workflow = async () =>
    (
      await caller().interviewManagement.options({
        completion: "ALL",
        applicationId: app.id,
      })
    ).applications.rows[0]!;
  const expiresAt = new Date(0);
  // Neither a matching email/name nor a non-tutor code grants a roster binding.
  await db.registrationCode.createMany({
    data: [
      {
        code: "MATCH",
        applicationId: unrelated.id,
        email: app.email,
        tutorId: "review-tutor",
        expiresAt,
      },
      {
        code: "CREWW",
        kind: "CREW",
        applicationId: app.id,
        tutorId: "review-tutor",
        expiresAt,
      },
    ],
  });
  expect((await read()).setupTutorId).toBeNull();
  await db.registrationCode.create({
    data: {
      code: "LINKA",
      applicationId: app.id,
      tutorId: "review-tutor",
      usedAt: new Date(),
      expiresAt,
    },
  });
  // Consumed/expired codes retain exact provenance without being redeemable again.
  expect((await read()).setupTutorId).toBe("review-tutor");
  expect((await workflow()).registration.href).toBe(
    "/admin/users#tutor-review-tutor",
  );
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .promotedTutorId,
  ).toBeNull();
  await db.registrationCode.create({
    data: {
      code: "LINKB",
      applicationId: app.id,
      tutorId: "review-tutor",
      expiresAt,
    },
  });
  expect((await read()).setupTutorId).toBe("review-tutor");
  await db.registrationCode.create({
    data: {
      code: "CLASH",
      applicationId: app.id,
      tutorId: otherTutor.id,
      expiresAt,
    },
  });
  expect((await read()).setupTutorId).toBeNull();
  expect((await workflow()).registration.href).not.toContain("/admin/users");
  await db.tutorApplication.update({
    where: { id: app.id },
    data: { promotedTutorId: "review-tutor" },
  });
  const codesBeforeRead = await db.registrationCode.findMany({
    orderBy: { id: "asc" },
  });
  expect((await read()).setupTutorId).toBe("review-tutor");
  expect((await workflow()).registration.href).toBe(
    "/admin/users#tutor-review-tutor",
  );
  const observerRow = (
    await caller("VIEWER", "review-viewer").admin.tutorApplications()
  ).find((row) => row.id === app.id)!;
  expect(observerRow).not.toHaveProperty("setupTutorId");
  expect(observerRow).not.toHaveProperty("promotedTutorId");
  expect(observerRow).not.toHaveProperty("registrationCodes");
  expect(
    await db.registrationCode.findMany({ orderBy: { id: "asc" } }),
  ).toEqual(codesBeforeRead);
});

it("management registration summary uses applied state and application-linked code metadata without provisioning", async () => {
  const { app } = await interviewFixture();
  const read = async () =>
    (
      await caller().interviewManagement.options({
        completion: "ALL",
        applicationId: app.id,
      })
    ).applications.rows[0]!;
  expect((await read()).registration.state).toBe("pendingDecision");
  await db.tutorApplication.update({
    where: { id: app.id },
    data: { status: "REJECTED" },
  });
  expect((await read()).registration.state).toBe("notEligible");
  const qualification = await db.tutorApplication.create({
    data: {
      name: "Approved qualification",
      email: "approved-qualification@example.test",
      type: "ADDITIONAL_SUBJECT",
      status: "ACCEPTED",
      requestedTutorId: "review-tutor",
      requestedSubjectId: "review-subject",
      qualificationReason: "Additional qualification evidence",
      decisionComment: "Granted qualifications",
    },
  });
  expect(
    (
      await caller().interviewManagement.options({
        completion: "ALL",
        applicationId: qualification.id,
      })
    ).applications.rows[0]?.registration.state,
  ).toBe("qualification");
  const pendingQualification = await db.tutorApplication.create({
    data: {
      name: "Pending higher level",
      email: "pending-higher@example.test",
      type: "HIGHER_LEVEL",
      requestedTutorId: "review-tutor",
      requestedSubjectId: "review-subject",
      qualificationReason: "Pending additional qualification evidence",
    },
  });
  expect(
    (
      await caller().interviewManagement.options({
        completion: "ALL",
        applicationId: pendingQualification.id,
      })
    ).applications.rows[0]?.registration,
  ).toEqual({ state: "qualification", href: null });
  await db.tutorApplication.update({
    where: { id: app.id },
    data: { status: "ACCEPTED" },
  });
  expect((await read()).registration.state).toBe("followUp");
  // An unrelated invitation sharing an email is never evidence for this application.
  await db.registrationCode.create({
    data: {
      code: "ZZZZZ",
      email: app.email,
      expiresAt: new Date(Date.now() + 3600000),
    },
  });
  expect((await read()).registration.state).toBe("followUp");
  const code = await db.registrationCode.create({
    data: {
      code: "ABCDE",
      applicationId: app.id,
      expiresAt: new Date(Date.now() + 3600000),
      pendingEmail: "private-challenge@example.test",
      emailCodeHash: "SECRET_HASH",
    },
  });
  expect((await read()).registration).toEqual({
    state: "codeActive",
    href: `/admin/registration-codes#registration-code-${code.id}`,
  });
  await db.registrationCode.update({
    where: { id: code.id },
    data: { expiresAt: new Date(0) },
  });
  expect((await read()).registration.state).toBe("codeExpired");
  await db.registrationCode.update({
    where: { id: code.id },
    data: { usedAt: new Date() },
  });
  expect((await read()).registration.state).toBe("codeUsed");
  await db.tutorApplication.update({
    where: { id: app.id },
    data: { promotedTutorId: "review-tutor" },
  });
  expect((await read()).registration).toEqual({
    state: "setupAvailable",
    href: "/admin/users#tutor-review-tutor",
  });
  await db.user.update({
    where: { id: "review-user" },
    data: { tutorAccessRevoked: true },
  });
  expect((await read()).registration).toEqual({
    state: "codeUsed",
    href: "/admin/users#tutor-review-tutor",
  });
  const serialized = JSON.stringify(await read());
  for (const privateValue of [
    "ABCDE",
    "SECRET_HASH",
    "private-challenge@example.test",
    "emailCodeHash",
    "passwordHash",
  ])
    expect(serialized).not.toContain(privateValue);
  expect(await db.registrationCode.count()).toBe(2);
  expect(await db.accountInvitation.count()).toBe(0);
  expect(
    (
      await caller().interviewManagement.options({
        completion: "ALL",
        applicationId: "missing-application",
      })
    ).applications.rows,
  ).toEqual([]);
});

it("completion validates actual evidence and live panel without partial records", async () => {
  const { app, panel } = await interviewFixture();
  const input = {
    applicationId: app.id,
    durationMin: 30,
    completedAt: new Date("2026-09-15"),
    attendedTutorIds: [panel[0]!.id],
    reason: "Actual evidence",
  };
  for (const invalid of [
    { durationMin: 0 },
    { durationMin: 481 },
    { durationMin: 30.5 },
    { attendedTutorIds: [] },
    { attendedTutorIds: [panel[0]!.id, panel[0]!.id] },
    { attendedTutorIds: ["unassigned-tutor"] },
    { completedAt: new Date(Date.now() + 86_400_000) },
  ])
    await expect(
      caller().interviewManagement.complete({ ...input, ...invalid }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await db.tutorQualification.deleteMany();
  await expect(
    caller().interviewManagement.complete(input),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.serviceHourAdjustment.count()).toBe(0);
  expect(
    await db.interviewAssignment.count({
      where: { applicationId: app.id, attended: true },
    }),
  ).toBe(0);
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .interviewCompletedAt,
  ).toBeNull();
});

it("interview management paginates open and completed panel history", async () => {
  const applications = Array.from({ length: 55 }, (_, index) => ({
    id: `paged-interview-${index}`,
    name: `Paged Candidate ${index}`,
    email: `paged-${index}@example.test`,
    createdAt: new Date(Date.UTC(2026, 0, index + 1)),
    interviewCompletedAt:
      index < 3 ? null : new Date(Date.UTC(2026, 2, index + 1)),
    interviewDurationMin: index < 3 ? null : 30,
  }));
  await db.tutorApplication.createMany({ data: applications });
  await db.interviewAssignment.createMany({
    data: applications.map((application) => ({
      applicationId: application.id,
      tutorId: "review-tutor",
      isHead: true,
    })),
  });

  const open = await caller().interviewManagement.options({
    page: 0,
    search: "",
    completion: "OPEN",
  });
  expect(open.applications.total).toBe(3);
  expect(open.applications.rows.map((application) => application.id)).toEqual([
    "paged-interview-2",
    "paged-interview-1",
    "paged-interview-0",
  ]);

  const completedHistory = await caller().interviewManagement.options({
    page: 2,
    search: "",
    completion: "COMPLETED",
  });
  expect(completedHistory.applications.total).toBe(52);
  expect(completedHistory.applications.rows).toHaveLength(12);
  expect(
    completedHistory.applications.rows.map((application) => application.id),
  ).toContain("paged-interview-3");

  const searched = await caller().interviewManagement.options({
    page: 0,
    search: "paged-54@example.test",
    completion: "ALL",
  });
  expect(searched.applications.total).toBe(1);
  expect(searched.applications.rows[0]?.id).toBe("paged-interview-54");
});

it("interview pagination visits every tied-timestamp application exactly once", async () => {
  const rows = Array.from({ length: 55 }, (_, index) => ({
    id: `tied-interview-${String(index).padStart(2, "0")}`,
    name: `Tied applicant ${index}`,
    email: `tied-${index}@example.test`,
    createdAt: new Date("2026-09-01T00:00:00Z"),
  }));
  await db.tutorApplication.createMany({ data: rows });
  await db.interviewAssignment.createMany({
    data: rows.map(({ id }) => ({
      applicationId: id,
      tutorId: "review-tutor",
    })),
  });
  const visited: string[] = [];
  for (let page = 0; page < 3; page++) {
    const result = await caller().interviewManagement.options({
      page,
      search: "Tied applicant",
      completion: "ALL",
    });
    expect(result.applications.total).toBe(rows.length);
    visited.push(...result.applications.rows.map(({ id }) => id));
  }
  expect(visited).toEqual(rows.map(({ id }) => id).reverse());
  expect(new Set(visited).size).toBe(rows.length);
});

it("panel assignment rejects missing qualification and a coordinator chair", async () => {
  const { app, panel } = await interviewFixture();
  let current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await db.tutorQualification.deleteMany();
  await expect(
    caller().admin.assignInterviewers({
      applicationId: app.id,
      tutorIds: panel.map((p) => p.id),
      headTutorId: panel[0]!.id,
      expectedUpdatedAt: current.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await caller().interviewManagement.qualify({
    tutorId: panel[1]!.id,
    subjectId: "review-subject",
    qualified: true,
  });
  await db.user.update({
    where: { id: "panel-user-0" },
    data: { role: "COORDINATOR" },
  });
  await db.user.update({
    where: { id: "panel-user-1" },
    data: { role: "ADMIN" },
  });
  current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await expect(
    caller().admin.assignInterviewers({
      applicationId: app.id,
      tutorIds: panel.map((p) => p.id),
      headTutorId: panel[0]!.id,
      expectedUpdatedAt: current.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});
it("the selected Admin chair can break a tie while a Head panelist cannot take over", async () => {
  const { app, panel } = await interviewFixture();
  await db.user.update({
    where: { id: "panel-user-1" },
    data: { role: "HEAD" },
  });
  const fourth = await db.tutor.create({
    data: { englishName: "Fourth", status: "ACTIVE" },
  });
  panel.push(fourth);
  await db.user.create({
    data: {
      id: "panel-user-3",
      email: "fourth@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      tutorId: fourth.id,
    },
  });
  let current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await caller().admin.assignInterviewers({
    applicationId: app.id,
    tutorIds: panel.map((p) => p.id),
    headTutorId: panel[0]!.id,
    expectedUpdatedAt: current.updatedAt,
  });
  for (let i = 0; i < 4; i++)
    await caller(
      i === 0 ? "ADMIN" : i === 1 ? "HEAD" : "TUTOR",
      `panel-user-${i}`,
      panel[i]!.id,
    ).tutor.castInterviewVote({ applicationId: app.id, accept: i < 2 });
  current = await db.tutorApplication.findUniqueOrThrow({
    where: { id: app.id },
  });
  await expect(
    caller().admin.setApplicationStatus({
      id: app.id,
      status: "ACCEPTED",
      expectedUpdatedAt: current.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(
    caller("HEAD", "panel-user-1", panel[1]!.id).tutor.decideInterview({
      applicationId: app.id,
      accept: true,
      comment: "Head is a panelist, not the selected chair",
      expectedUpdatedAt: current.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    caller("ADMIN", "panel-user-0", panel[0]!.id).tutor.decideInterview({
      applicationId: app.id,
      accept: true,
      comment: "Chair tie-break",
      expectedUpdatedAt: current.updatedAt,
      completion: {
        completedAt: new Date("2026-09-15T04:00:00Z"),
        durationMin: 30,
        attendedTutorIds: panel.map((p) => p.id),
      },
    }),
  ).resolves.toEqual({ ok: true });
  expect(await db.approvalRequest.count()).toBe(0);
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
      .status,
  ).toBe("ACCEPTED");
});
it.each(["ADMIN", "HEAD", "COORDINATOR"] as const)(
  "completion rechecks the selected %s chair independently of a Head panelist",
  async (chairRole) => {
    const { app, panel } = await interviewFixture();
    await db.user.update({
      where: { id: "panel-user-0" },
      data: { role: chairRole },
    });
    await db.user.update({
      where: { id: "panel-user-1" },
      data: { role: "HEAD" },
    });
    const complete = caller().interviewManagement.complete({
      applicationId: app.id,
      durationMin: 30,
      completedAt: new Date("2026-09-15"),
      attendedTutorIds: panel.map((member) => member.id),
      reason: "Verified completed panel attendance",
    });
    if (chairRole === "COORDINATOR") {
      await expect(complete).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Select an Admin or Head panelist as chair.",
      });
      expect(await db.serviceHourAdjustment.count()).toBe(0);
      expect(
        (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
          .interviewCompletedAt,
      ).toBeNull();
    } else {
      await expect(complete).resolves.toEqual({ ok: true });
      expect(await db.serviceHourAdjustment.count()).toBe(panel.length);
    }
  },
);
it("Q3 starts a fresh meeting allowance, and excused meetings never consume it", async () => {
  const person = await db.tutor.create({
    data: { englishName: "Semester Tester" },
  });
  await db.term.create({
    data: {
      id: "q3-test",
      name: "Q3",
      schoolYear: "26-27",
      quarter: "Q3",
      active: false,
    },
  });
  for (const termId of ["review-term", "q3-test"]) {
    for (let i = 0; i < 4; i++) {
      const m = await db.tutorMeeting.create({
        data: {
          title: "Count",
          termId,
          date: new Date(`2026-09-${11 + i}T04:00:00Z`),
        },
      });
      await caller().admin.recordMeetingAttendance({
        meetingId: m.id,
        entries: [
          {
            tutorId: person.id,
            status: i === 0 ? "EXCUSED_ABSENT" : "UNEXCUSED_ABSENT",
          },
        ],
      });
    }
  }
  expect(
    await db.serviceHourAdjustment.count({ where: { tutorId: person.id } }),
  ).toBe(0);
});
it("school calendar overrides extend appeal deadlines and permit make-up school days", async () => {
  const { appealDeadline } = await import("./student");
  const start = new Date("2026-09-04T03:00:00Z");
  expect(appealDeadline(start).toISOString()).toBe("2026-09-11T15:59:59.999Z");
  expect(
    appealDeadline(start, [
      { date: "2026-09-07", isSchoolDay: false },
    ]).toISOString(),
  ).toBe("2026-09-14T15:59:59.999Z");
  expect(
    appealDeadline(start, [
      { date: "2026-09-05", isSchoolDay: true },
    ]).toISOString(),
  ).toBe("2026-09-10T15:59:59.999Z");
  await caller().student.setCalendarDay({
    date: "2026-09-07",
    isSchoolDay: false,
    note: "Holiday",
  });
  expect(await caller().student.calendar()).toHaveLength(1);
  await expect(
    tutor().student.setCalendarDay({
      date: "2026-09-08",
      isSchoolDay: false,
      note: "Not authorized",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("verified student email changes synchronize their tutee profile", async () => {
  await studentAccount();
  await db.emailVerificationCode.create({
    data: {
      userId: "student-one",
      purpose: "EMAIL_CHANGE",
      targetEmail: "changed-student@example.test",
      codeHash: hashCode("ABCDE"),
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  expect(await confirmEmailChange("student-one", "ABCDE")).toBe(true);
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: "review-tutee" } })).email,
  ).toBe("changed-student@example.test");
});
it("rejected translation drafts never become public, and students cannot inspect drafts", async () => {
  await db.user.update({
    where: { id: "review-user" },
    data: { canTranslate: true },
  });
  await tutor().localization.setString({
    locale: "en",
    key: "workflows.messages",
    value: "Do not publish",
  });
  const draft = await db.translationDraft.findFirstOrThrow();
  await caller().translationReview.decide({
    id: draft.id,
    approve: false,
    expectedUpdatedAt: draft.updatedAt,
  });
  expect(await db.messageOverride.count()).toBe(0);
  const student = await studentAccount();
  await expect(
    student.translationReview.list({ page: 0 }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

// Exercise the real API/transactions: simultaneous actions must leave one coherent decision.
for (const kind of ["tutor", "crew"] as const) {
  const request = () =>
    kind === "tutor"
      ? tutor().tutor.requestOptOut({ reason: "Membership regression" })
      : tutor().crew.requestOptOut({ reason: "Membership regression" });
  const findRequests = () =>
    kind === "tutor"
      ? db.tutorStatusRequest.findMany({ where: { tutorId: "review-tutor" } })
      : db.crewStatusRequest.findMany({ where: { userId: "review-user" } });
  const decide = (id: string, approve = true) =>
    kind === "tutor"
      ? caller().admin.decideTutorRequest({ requestId: id, approve })
      : caller().admin.decideCrewRequest({
          requestId: id,
          action: approve ? "APPROVE" : "DENY",
        });
  const recall = (id: string) =>
    kind === "tutor"
      ? tutor().tutor.recallStatusRequest({ requestId: id })
      : tutor().crew.recallOptOut();
  const prepare = async () => {
    await db.user.update({
      where: { id: "review-user" },
      data: { crewStatus: "ACTIVE" },
    });
    await request();
    const row = (await findRequests())[0]!;
    const eligibleAt = new Date(Date.now() - 86_400_000);
    if (kind === "tutor")
      await db.tutorStatusRequest.update({
        where: { id: row.id },
        data: { eligibleAt },
      });
    else
      await db.crewStatusRequest.update({
        where: { id: row.id },
        data: { eligibleAt },
      });
    return row.id;
  };
  const status = async () =>
    kind === "tutor"
      ? (await db.tutor.findUniqueOrThrow({ where: { id: "review-tutor" } }))
          .status
      : (await db.user.findUniqueOrThrow({ where: { id: "review-user" } }))
          .crewStatus;

  it(
    kind + " membership: concurrent submissions reserve one pending request",
    async () => {
      await db.user.update({
        where: { id: "review-user" },
        data: { crewStatus: "ACTIVE" },
      });
      const results = await Promise.allSettled([
        request(),
        request(),
        request(),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await findRequests()).toHaveLength(1);
    },
  );

  it(
    kind +
      " membership: concurrent reentry is single and approval restores access",
    async () => {
      if (kind === "tutor")
        await db.tutor.update({
          where: { id: "review-tutor" },
          data: { status: "OPTED_OUT" },
        });
      else
        await db.user.update({
          where: { id: "review-user" },
          data: { crewStatus: "OPTED_OUT" },
        });
      const reenter = () =>
        kind === "tutor"
          ? tutor().tutor.requestReentry({ reason: "Ready to return" })
          : tutor().crew.requestReentry();
      const results = await Promise.allSettled([reenter(), reenter()]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rows = await findRequests();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.eligibleAt).toBeNull();
      await decide(rows[0]!.id);
      expect(await status()).toBe("ACTIVE");
    },
  );

  it(
    kind +
      " membership: legacy duplicate evidence survives and cannot repeat approval",
    async () => {
      const id = await prepare();
      const data = {
        kind: "OPT_OUT" as const,
        eligibleAt: new Date(Date.now() - 86_400_000),
        reason: "Legacy duplicate",
      };
      const duplicate =
        kind === "tutor"
          ? await db.tutorStatusRequest.create({
              data: { tutorId: "review-tutor", ...data },
            })
          : await db.crewStatusRequest.create({
              data: { userId: "review-user", ...data },
            });
      await decide(id);
      await expect(decide(duplicate.id)).rejects.toThrow("Membership changed");
      await decide(duplicate.id, false);
      expect(await findRequests()).toHaveLength(2);
      expect((await findRequests()).map((row) => row.state).sort()).toEqual([
        "APPROVED",
        "DENIED",
      ]);
      expect(await status()).toBe("OPTED_OUT");
    },
  );

  it(
    kind + " membership: recall and approval cannot overwrite each other",
    async () => {
      const id = await prepare();
      const results = await Promise.allSettled([recall(id), decide(id)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const row = (await findRequests())[0]!;
      expect(["APPROVED", "RECALLED"]).toContain(row.state);
      expect(await status()).toBe(
        row.state === "APPROVED" ? "OPTED_OUT" : "ACTIVE",
      );
      expect(await db.auditLog.count({ where: { entityId: id } })).toBe(
        row.state === "APPROVED" ? 1 : 0,
      );
    },
  );

  it(
    kind + " membership: competing reviewers commit only one decision",
    async () => {
      const id = await prepare();
      const results = await Promise.allSettled([decide(id), decide(id, false)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const row = (await findRequests())[0]!;
      expect(await status()).toBe(
        row.state === "APPROVED" ? "OPTED_OUT" : "ACTIVE",
      );
      expect(await db.auditLog.count({ where: { entityId: id } })).toBe(1);
    },
  );

  it(
    kind +
      " membership: an audit failure rolls back decision, status and notification",
    async () => {
      const id = await prepare();
      const before = await db.notification.count();
      const failure = vi
        .spyOn(audit, "recordAudit")
        .mockRejectedValueOnce(new Error("membership audit unavailable"));
      try {
        await expect(decide(id)).rejects.toThrow(
          "membership audit unavailable",
        );
      } finally {
        failure.mockRestore();
      }
      expect((await findRequests())[0]!.state).toBe("PENDING");
      expect(await status()).toBe("ACTIVE");
      expect(await db.notification.count()).toBe(before);
      await expect(decide(id)).resolves.toEqual({ ok: true });
    },
  );

  it(
    kind +
      " membership: old requests cannot reactivate or opt out a manually archived member",
    async () => {
      const id = await prepare();
      if (kind === "tutor")
        await db.tutor.update({
          where: { id: "review-tutor" },
          data: { status: "ARCHIVED" },
        });
      else
        await db.user.update({
          where: { id: "review-user" },
          data: { role: "CREW", crewStatus: "INACTIVE" },
        });
      await expect(decide(id)).rejects.toThrow("Membership changed");
      expect((await findRequests())[0]!.state).toBe("PENDING");
      await expect(decide(id, false)).resolves.toEqual({ ok: true });
      expect(await status()).toBe(kind === "tutor" ? "ARCHIVED" : "INACTIVE");
    },
  );
}

// Initial setup is read-only state; current-policy participation guards remain strict.
it.each(["missing", "empty"])(
  "reports %s English policy without granting participation",
  async (publication) => {
    await db.policyAcceptance.deleteMany({ where: { userId: "review-user" } });
    if (publication === "missing")
      await db.policyDocument.deleteMany({
        where: { slug: "tutor-policy", locale: "en" },
      });
    else
      await db.policyDocument.updateMany({
        where: { slug: "tutor-policy", locale: "en" },
        data: { body: "  " },
      });
    await db.user.update({
      where: { id: "review-user" },
      data: { role: "HEAD" },
    });
    expect(await studentPolicyStatus(db, "review-user")).toEqual({
      state: "setup",
      missingSlugs: ["tutor-policy"],
      canManagePolicies: true,
    });
    await expect(currentPolicy(db, "tutor-policy")).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    await expect(
      acceptStudentPolicy(
        db,
        "review-user",
        "obsolete",
        "unused-ticket",
        "tutor-policy",
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(
      await db.policyAcceptance.count({ where: { userId: "review-user" } }),
    ).toBe(0);
    await db.user.update({
      where: { id: "review-user" },
      data: { role: "TUTOR" },
    });
    expect(await studentPolicyStatus(db, "review-user")).toMatchObject({
      state: "setup",
      canManagePolicies: false,
    });
  },
);
it("reviews published memberships even when another membership has no publication", async () => {
  await db.user.update({
    where: { id: "review-user" },
    data: { tuteeMember: true },
  });
  await db.policyAcceptance.deleteMany({ where: { userId: "review-user" } });
  await db.policyDocument.deleteMany({ where: { slug: "tutee-policy" } });
  expect(await studentPolicyStatus(db, "review-user")).toMatchObject({
    state: "review",
    slug: "tutor-policy",
  });
  expect(await studentPolicyStatus(db, "review-user", true)).toMatchObject({
    state: "setup",
    missingSlugs: ["tutee-policy"],
  });
  await db.user.update({
    where: { id: "review-user" },
    data: { role: "VIEWER", tuteeMember: false, tutorId: null },
  });
  expect(await studentPolicyStatus(db, "review-user", true)).toBeNull();
  expect(await studentPolicyStatus(db, "review-head")).toBeNull();
});
import { expectNoCodeSecrets } from "~/test/code-secrets";
