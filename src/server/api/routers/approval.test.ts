import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { assertIsolatedShippingTestDatabase } from "~/test/database-guard";
import type { Session } from "next-auth";
import type { Prisma } from "../../../../generated/prisma";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { createCaller } from "../root";
import { currentPolicy } from "~/server/policy-acceptance";
import { db } from "~/server/db";
import {
  ApprovalQueued,
  parseProposal,
  fingerprint,
  proposalAuthority,
  proposalTargets,
  queueProposal,
} from "~/server/approvals";
import { databaseScope } from "~/server/db-scope";
import { notifyAdmins } from "~/server/notifications/create";
import { APPROVAL_OPERATIONS } from "~/lib/approval-policy";
import { appRouter } from "../root";
import { TRPCError, type AnyTRPCProcedure } from "@trpc/server";
import { resetTestDatabase } from "~/test/db-reset";

const actor = (id: string, role: Session["role"] = "COORDINATOR") =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: "Cookie name", email: `${id}@example.test` },
      role,
      tutorId: null,
      sessionVersion: 0,
      historyAccessRevision: 0,
      expires: "2099-01-01T00:00:00Z",
    },
  });
const trainee = () => actor("approval-coordinator");
const admin = () => actor("approval-admin", "ADMIN");
const head = () => actor("approval-head", "HEAD");
async function queued(work: () => Promise<unknown>) {
  try {
    await work();
  } catch (error) {
    const cause = (error as { cause: unknown }).cause;
    expect(cause).toBeInstanceOf(ApprovalQueued);
    return db.approvalRequest.findUniqueOrThrow({
      where: { id: (cause as ApprovalQueued).approvalId },
    });
  }
  throw new Error("Expected a queued proposal, not a successful live save");
}

/** Build pre-policy pending evidence without invoking a now-direct Admin mutation. */
async function legacyProposal(operation: string, input: unknown, requesterId = "approval-admin") {
  const request = await queueProposal({ user: { id: requesterId, name: "Original requester" }, role: "ADMIN", tutorId: null, expires: "2099-01-01" }, operation, input);
  const targets = request.targets as Record<string, Prisma.InputJsonValue>;
  delete targets.reviewPolicyVersion;
  targets.reviewAuthority = { category: "ACCOUNT_ACCESS", directRoles: ["HEAD"], requesterRoles: ["ADMIN", "HEAD"], reviewerRoles: ["HEAD"] };
  return db.approvalRequest.update({ where: { id: request.id }, data: { targets, fingerprint: fingerprint(targets) } });
}

beforeEach(async () => {
  assertIsolatedShippingTestDatabase(process.env.DATABASE_URL, ["/shbs_coordinator_approvals_test"]);
  await resetTestDatabase(db);
  await db.user.createMany({
    data: [
      ["approval-coordinator", "COORDINATOR", "Alex Newcomer"],
      ["approval-other", "COORDINATOR", "Alex Newcomer"],
      ["approval-admin", "ADMIN", "Morgan Admin"],
      ["approval-head", "HEAD", "Jordan Head"],
      ["approval-tutor", "TUTOR", "Taylor Tutor"],
      ["approval-viewer", "VIEWER", "Robin Viewer"],
      ["approval-crew", "CREW", "Casey Crew"],
    ].map(([id, role, name]) => ({ emailVerifiedAt: new Date(),
      id: id!,
      role: role as Session["role"],
      name,
      email: `${id}@example.test`,
    })),
  });
  await db.term.create({
    data: {
      id: "approval-term",
      name: "Approval Term",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
});
afterAll(() => db.$disconnect());

it("queues Coordinator settings for Admin and rejects non-staff before creating a request", async () => {
  const request = await queued(() => trainee().program.setSignupWindow({
    audience: "tutee", enabled: true, opensAt: null, closesAt: null,
    previewUrl: "https://example.test/intake", expectedTermId: "approval-term",
  }));
  expect(await db.term.findUniqueOrThrow({ where: { id: "approval-term" } })).toMatchObject({ signupPreviewUrl: null });
  const pendingCount = await db.approvalRequest.count();
  await expect(actor("approval-viewer", "VIEWER").program.setSignupWindow({ opensAt: null, previewUrl: null })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.approvalRequest.count()).toBe(pendingCount);
  await expect(trainee().approval.decide({ id: request.id, approve: true, note: "Cannot self-review" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect((await admin().approval.list()).rows[0]).toMatchObject({ canDecide: true, reviewerRoles: ["ADMIN", "HEAD"] });
  await head().approval.decide({ id: request.id, approve: true, note: "Reviewed intake" });
  expect(await db.term.findUniqueOrThrow({ where: { id: "approval-term" } })).toMatchObject({ signupPreviewUrl: "https://example.test/intake" });
});

it("does not replay a setting proposal after its Coordinator loses management access", async () => {
  const request = await queued(() => trainee().program.setTimeZone({ timeZone: "UTC", expectedTimeZone: "Asia/Shanghai" }));
  await db.user.update({ where: { id: "approval-coordinator" }, data: { role: "VIEWER" } });
  await expect(head().approval.decide({ id: request.id, approve: true, note: "Old Admin proposal" })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.programSettings.findUnique({ where: { id: "program" } })).toBeNull();
  expect(await db.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({ state: "PENDING" });
});

it("records global settings/term evidence and rejects configuration drift", async () => {
  const request = await queued(() => trainee().program.setTimeZone({ timeZone: "UTC", expectedTimeZone: "Asia/Shanghai" }));
  expect(request.targets).toMatchObject({ authorityContext: { version: 1, programSettings: null, term: { id: "approval-term" } } });
  await db.programSettings.create({ data: { id: "program", timeZone: "Europe/London" } });
  await expect(head().approval.decide({ id: request.id, approve: true, note: "Settings changed" })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.programSettings.findUniqueOrThrow({ where: { id: "program" } })).toMatchObject({ timeZone: "Europe/London" });
});

it("routes settings to active Admins once while Head remains a fallback reviewer", async () => {
  await db.user.createMany({ data: [
    { emailVerifiedAt: new Date(), id: "approval-head-two", role: "HEAD", email: "head-two@example.test" },
    { emailVerifiedAt: new Date(), id: "approval-head-suspended", role: "HEAD", email: "head-suspended@example.test", suspendedAt: new Date() },
  ] });
  const request = await queued(() => trainee().program.setTimeZone({ timeZone: "UTC", expectedTimeZone: "Asia/Shanghai" }));
  const retry = await queued(() => trainee().program.setTimeZone({ timeZone: "UTC", expectedTimeZone: "Asia/Shanghai" }));
  expect(retry.id).toBe(request.id);
  const notices = await db.notification.findMany({ where: { link: `/admin/approvals?request=${request.id}` } });
  expect(notices.map((notice) => notice.userId).sort()).toEqual(["approval-admin"]);
  expect(notices.every((notice) => notice.title === "Management change awaiting approval")).toBe(true);
});

it("notifies Admins for ordinary work and Head for refresh work", async () => {
  await db.user.createMany({ data: [
    { emailVerifiedAt: new Date(), id: "approval-extra-admin", email: "extra-admin@example.test", role: "ADMIN" },
    { emailVerifiedAt: new Date(), id: "approval-extra-head", email: "extra-head@example.test", role: "HEAD" },
    { emailVerifiedAt: new Date(), id: "approval-suspended-head", email: "suspended-head@example.test", role: "HEAD", suspendedAt: new Date() },
    { emailVerifiedAt: new Date(), id: "approval-merged-admin", email: "merged-admin@example.test", role: "ADMIN", mergedIntoId: "approval-admin" },
  ] });
  await notifyAdmins({ title: "Daily review", event: "tutor_application_pending" });
  await notifyAdmins({ title: "Refresh review", event: "management_head_review_pending" }, { headOnly: true });
  await notifyAdmins({ title: "Operational update" });
  const reviewers = async (title: string) => (await db.notification.findMany({ where: { title }, orderBy: { userId: "asc" } })).map((row) => row.userId);
  expect(await reviewers("Daily review")).toEqual(["approval-admin", "approval-extra-admin"]);
  expect(await reviewers("Refresh review")).toEqual(["approval-extra-head", "approval-head"]);
  expect(await reviewers("Operational update")).toEqual([
    "approval-admin", "approval-extra-admin", "approval-extra-head", "approval-head",
  ]);
});

it("rejects Coordinator management grants while allowing Admin review of participation requests", async () => {
  for (const kind of ["ADMIN", "COORDINATOR"] as const)
    await expect(trainee().admin.issueRegistrationCode({ kind })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.approvalRequest.count()).toBe(0);
  for (const kind of ["TUTOR", "CREW"] as const) {
    const request = await queued(() => trainee().admin.issueRegistrationCode({ kind }));
    expect((await head().approval.list({ requestId: request.id })).rows[0]).toMatchObject({ canDecide: true, reviewerRoles: ["ADMIN", "HEAD"] });
    await expect(trainee().approval.decide({ id: request.id, approve: true, note: "Coordinator cannot review" }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    const notices = await db.notification.findMany({ where: { link: `/admin/approvals?request=${request.id}` } });
    expect(notices.map((notice) => notice.userId)).toEqual(["approval-admin"]);
  }
  expect(await db.registrationCode.count()).toBe(0);
});

it.each([undefined, "TUTOR", "CREW"] as const)("lets Admin issue %s codes immediately with private lifecycle evidence and applies revocation directly", async (kind) => {
  const issued = await admin().admin.issueRegistrationCode({ kind, label: "Participation invitation" });
  expect(issued.kind).toBe(kind ?? "TUTOR");
  expect(typeof issued.code).toBe("string");
  expect(await db.registrationCode.findUniqueOrThrow({ where: { id: issued.id } })).toMatchObject({
    kind: kind ?? "TUTOR", issuedById: "approval-admin", usedAt: null,
  });
  expect(await db.approvalRequest.count()).toBe(0);
  const audit = await db.auditLog.findFirstOrThrow({ where: { entityId: issued.id, operation: "registration.issue" } });
  expect(audit).toMatchObject({ userId: "approval-admin", approvalId: null,
    details: { actorRole: "ADMIN", outcome: "APPLIED", kind: kind ?? "TUTOR", before: { issued: false }, after: { issued: true } },
  });
  expect(JSON.stringify(await db.auditLog.findMany())).not.toContain(issued.code);
  await admin().admin.revokeRegistrationCode({ id: issued.id });
  expect(await db.registrationCode.findUnique({ where: { id: issued.id } })).toBeNull();
  expect(await db.approvalRequest.count()).toBe(0);
  expect(JSON.stringify(await db.auditLog.findMany())).not.toContain(issued.code);
});

it("checks current Admin authority before issuing codes even when a session retains the Admin role", async () => {
  await db.user.update({ where: { id: "approval-admin" }, data: { role: "COORDINATOR" } });
  const request = await queued(() => admin().admin.issueRegistrationCode({ kind: "TUTOR" }));
  expect(request).toMatchObject({ requesterId: "approval-admin", state: "PENDING" });
  expect(await db.registrationCode.count()).toBe(0);
});

it("retains secret-free legacy role proposals and requires a fresh reviewer password", async () => {
  const target = await db.user.create({ data: { emailVerifiedAt: new Date(), role: "COORDINATOR", email: "role-proposal@example.test" } });
  const request = await legacyProposal("admin.setUserRole", { userId: target.id, role: "ADMIN", confirmPassword: "REQUESTER_PRIVATE_PASSWORD" });
  expect(JSON.stringify(request)).not.toContain("REQUESTER_PRIVATE_PASSWORD");
  await expect(head().approval.decide({ id: request.id, approve: true, note: "Missing identity evidence" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.user.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ role: "COORDINATOR" });
});

it("re-evaluates legacy management invitation revocation without changing its evidence", async () => {
  for (const kind of ["ADMIN", "COORDINATOR"] as const) {
    const code = await db.registrationCode.create({ data: {
      kind, code: kind === "ADMIN" ? "ADMN2" : "CORD2",
      emailCodeHash: "private-verification-hash", expiresAt: new Date("2099-01-01"),
    } });
    await expect(trainee().admin.revokeRegistrationCode({ id: code.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.approvalRequest.count({ where: { operation: "admin.revokeRegistrationCode", state: "PENDING" } })).toBe(0);
    const request = await legacyProposal("admin.revokeRegistrationCode", { id: code.id });
    expect(await db.registrationCode.findUnique({ where: { id: code.id } })).not.toBeNull();
    expect(JSON.stringify(request)).not.toContain(code.code);
    expect(JSON.stringify(request)).not.toContain("private-verification-hash");
    await expect(admin().approval.decide({ id: request.id, approve: true, note: "Cannot apply access changes" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await head().approval.decide({ id: request.id, approve: true, note: "Invitation revocation reviewed" });
    expect(await db.registrationCode.findUnique({ where: { id: code.id } })).toBeNull();
  }
});

it("allows initial slot edits but queues propagation into recorded attendance for Admin", async () => {
  const tutor = await db.tutor.create({ data: { englishName: "Slot Tutor" } });
  const slot = await db.timeSlot.create({ data: { label: "Slot", dayOfWeek: 1, startMin: 900, endMin: 960 } });
  const edit = (endMin: number) => ({ id: slot.id, label: "Slot", dayOfWeek: 1, startMin: 900, endMin, active: true });
  // Without submitted attendance this is ordinary timetable maintenance.
  await admin().admin.updateTimeSlot(edit(970));
  expect(await db.approvalRequest.count()).toBe(0);
  const pairing = await db.pairing.create({ data: {
    tutorId: tutor.id, termId: "approval-term", subject: "Math", timeSlotId: slot.id,
    scheduleConfirmed: true, dayOfWeek: 1, startMin: 900, endMin: 970,
  } });
  const attendance = await db.session.create({ data: {
    pairingId: pairing.id, tutorId: tutor.id, timeSlotId: slot.id,
    date: new Date("2026-10-05"), month: "2026-10", schoolYear: "26-27", quarter: "Q1",
    startMin: 900, endMin: 970, durationMin: 70, shFactor: 2, shCount: 70 / 30,
  } });
  const before = await db.session.findUniqueOrThrow({ where: { id: attendance.id } });
  const request = await queued(() => trainee().admin.updateTimeSlot(edit(990)));
  expect(await db.session.findUniqueOrThrow({ where: { id: attendance.id } })).toEqual(before);
  expect(await db.timeSlot.findUniqueOrThrow({ where: { id: slot.id } })).toMatchObject({ endMin: 970 });
  expect(JSON.stringify(request.targets)).toContain(attendance.id);
  await expect(trainee().approval.decide({ id: request.id, approve: true, note: "Coordinator cannot review recorded hours" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await head().approval.decide({ id: request.id, approve: true, note: "Recorded time and hours checked" });
  expect(await db.session.findUniqueOrThrow({ where: { id: attendance.id } })).toMatchObject({ endMin: 990, durationMin: 90, shCount: 3 });
});

it("classifies historical slot edits affecting pending or credit-leaking held zero-window blocks as REVERSAL while keeping closed zero-credit holds DAILY_OPERATION", async () => {
  const tutor = await db.tutor.create({ data: { englishName: "Zero Hold Tutor" } });
  const slot = await db.timeSlot.create({
    data: { label: "Zero Slot", dayOfWeek: 1, startMin: 900, endMin: 960 },
  });
  const pairing = await db.pairing.create({
    data: {
      tutorId: tutor.id,
      termId: "approval-term",
      subject: "Physics",
      timeSlotId: slot.id,
      scheduleConfirmed: true,
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
    },
  });
  const zeroPrimary = await db.session.create({
    data: {
      id: "zero-approval-primary",
      mergeGroupId: "zero-approval-primary",
      pairingId: pairing.id,
      tutorId: tutor.id,
      timeSlotId: slot.id,
      date: new Date("2026-10-05"),
      month: "2026-10",
      schoolYear: "26-27",
      quarter: "Q1",
      startMin: 0,
      endMin: 0,
      durationMin: 0,
      shFactor: 0,
      shCount: 0,
    },
  });
  const zeroSibling = await db.session.create({
    data: {
      id: "zero-approval-sibling",
      mergeGroupId: "zero-approval-primary",
      pairingId: pairing.id,
      tutorId: tutor.id,
      timeSlotId: null,
      date: new Date("2026-10-05"),
      month: "2026-10",
      schoolYear: "26-27",
      quarter: "Q1",
      startMin: 0,
      endMin: 0,
      durationMin: 0,
      shFactor: 0,
      shCount: 0,
    },
  });
  const edit = (endMin: number) => ({
    id: slot.id,
    label: "Zero Slot",
    dayOfWeek: 1,
    startMin: 900,
    endMin,
    active: true,
  });

  // 1. Closed WARNED hold already at zero credit -> DAILY_OPERATION (Admin applies directly).
  const flag = await db.sessionFlag.create({
    data: {
      sessionId: zeroSibling.id,
      tutorId: tutor.id,
      expected: -1,
      observed: -1,
      state: "WARNED",
      resolvedAt: new Date(),
      resolvedById: "approval-head",
    },
  });
  expect(
    (await proposalAuthority(db, "admin.updateTimeSlot", edit(990)))?.category,
  ).toBe("DAILY_OPERATION");
  await admin().admin.updateTimeSlot(edit(990));
  expect(await db.approvalRequest.count()).toBe(0);
  expect(await db.timeSlot.findUniqueOrThrow({ where: { id: slot.id } })).toMatchObject({ endMin: 990 });

  // 2. Closed WARNED hold with leaked credit -> REVERSAL (queued for Admin/Head review).
  await db.session.update({
    where: { id: zeroPrimary.id },
    data: { shFactor: 1, shCount: 1 },
  });
  expect(
    (await proposalAuthority(db, "admin.updateTimeSlot", edit(1020)))?.category,
  ).toBe("REVERSAL");
  expect(
    (
      await proposalAuthority(db, "admin.updateTimeSlot", {
        ...edit(1020),
        preserveHistory: true,
      })
    )?.category,
  ).toBe("DAILY_OPERATION");
  const leakedReq = await queued(() => trainee().admin.updateTimeSlot(edit(1020)));
  expect(leakedReq).toMatchObject({
    operation: "admin.updateTimeSlot",
    state: "PENDING",
  });
  await expect(
    trainee().approval.decide({
      id: leakedReq.id,
      approve: true,
      note: "Coordinator cannot review held credit repair",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await head().approval.decide({
    id: leakedReq.id,
    approve: true,
    note: "Repair leaked credit on held block",
  });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: zeroPrimary.id } }),
  ).toMatchObject({ shFactor: 0, shCount: 0 });

  // 3. PENDING submission hold on sibling -> REVERSAL (queued even when shFactor/shCount are 0).
  await db.sessionFlag.update({
    where: { id: flag.id },
    data: { state: "PENDING", resolvedAt: null, resolvedById: null },
  });
  expect(
    (await proposalAuthority(db, "admin.updateTimeSlot", edit(1050)))?.category,
  ).toBe("REVERSAL");
  expect(
    (
      await proposalAuthority(db, "admin.updateTimeSlot", {
        ...edit(1050),
        preserveHistory: true,
      })
    )?.category,
  ).toBe("DAILY_OPERATION");
  const pendingReq = await queued(() => trainee().admin.updateTimeSlot(edit(1050)));
  expect(pendingReq).toMatchObject({
    operation: "admin.updateTimeSlot",
    state: "PENDING",
  });
  await expect(
    trainee().approval.decide({
      id: pendingReq.id,
      approve: true,
      note: "Coordinator cannot review pending warning renewal",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await head().approval.decide({
    id: pendingReq.id,
    approve: true,
    note: "Renew pending sibling warning",
  });
  const renewed = await db.sessionFlag.findUniqueOrThrow({
    where: { sessionId: zeroSibling.id },
  });
  expect(renewed.id).not.toBe(flag.id);
  expect(renewed.state).toBe("PENDING");
});

it("keeps qualification grants until Admin reviews their removal", async () => {
  const tutor = await db.tutor.create({ data: { englishName: "Qualification correction tutor", status: "ACTIVE" } });
  const subject = await db.subject.create({ data: { name: "Qualification correction subject" } });
  await db.tutorQualification.create({ data: { tutorId: tutor.id, subjectId: subject.id,
    approvedById: "approval-admin", grants: { create: { subjectId: subject.id } } } });
  const request = await queued(() => trainee().interviewManagement.qualify({ tutorId: tutor.id, subjectId: subject.id, qualified: false }));
  expect(await db.tutorQualification.count()).toBe(1);
  await expect(trainee().approval.decide({ id: request.id, approve: true, note: "Needs Admin" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await head().approval.decide({ id: request.id, approve: true, note: "Recorded correction reviewed" });
  expect(await db.tutorQualification.count()).toBe(0);
});

it("keeps private message bodies out of restoration evidence and legacy messages out of the queue", async () => {
  const message = await db.directMessage.create({ data: {
    senderId: "approval-tutor", recipientId: "approval-viewer", clientKey: "private-restore-key",
    body: "PRIVATE_RESTORATION_BODY", supervisable: true, hiddenAt: new Date(),
  } });
  const request = await legacyProposal("messaging.moderate", { id: message.id, hide: false, reason: "Moderation correction" });
  expect(JSON.stringify(request)).not.toContain("PRIVATE_RESTORATION_BODY");
  expect(JSON.stringify(request.targets)).not.toContain("private-restore-key");
  expect((await db.directMessage.findUniqueOrThrow({ where: { id: message.id } })).hiddenAt).not.toBeNull();
  await head().approval.decide({ id: request.id, approve: true, note: "Reviewed restoration" });
  expect((await db.directMessage.findUniqueOrThrow({ where: { id: message.id } })).hiddenAt).toBeNull();
  const legacy = await db.directMessage.create({ data: {
    senderId: "approval-tutor", recipientId: "approval-viewer", clientKey: "legacy-restore-key",
    body: "LEGACY_PRIVATE_BODY", supervisable: false, hiddenAt: new Date(),
  } });
  await expect(admin().messaging.moderate({ id: legacy.id, hide: false, reason: "Must remain private" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await db.approvalRequest.count()).toBe(1);
});

it("captures room identity for block review while retaining legacy proposal fingerprints", async () => {
  const room = await db.room.create({ data: { name: "Immutable room name" } });
  const block = await admin().admin.createRoomUnavailability({
    roomId: room.id,
    dayOfWeek: 1,
    startMin: 60,
    endMin: 120,
  });
  const request = await queued(() =>
    trainee().admin.deleteRoomUnavailability({ id: block.id }),
  );
  expect(request.targets).toMatchObject({
    roomBlockContext: { id: room.id, name: "Immutable room name" },
  });
  // Existing requests never had this display context. Replaying one must compare
  // the old evidence shape, rather than forcing an unrelated stale rejection.
  const legacyTargets = await proposalTargets(
    db,
    request.operation,
    request.payload,
  );
  await db.approvalRequest.update({
    where: { id: request.id },
    data: { targets: legacyTargets, fingerprint: fingerprint(legacyTargets) },
  });
  await head().approval.decide({
    id: request.id,
    approve: true,
    note: "Legacy evidence remains valid",
  });
  expect(
    await db.roomUnavailability.findUnique({ where: { id: block.id } }),
  ).toBeNull();
});

it("queues room block additions, edits and removals until Admin/Head approval", async () => {
  const room = await db.room.create({ data: { name: "Room block requests" } });
  const addition = await queued(() =>
    trainee().admin.createRoomUnavailability({
      roomId: room.id,
      dayOfWeek: 1,
      startMin: 720,
      endMin: 780,
      reason: "Assembly",
    }),
  );
  expect(await db.roomUnavailability.count()).toBe(0);
  await admin().approval.decide({
    id: addition.id,
    approve: true,
    note: "Available for assembly",
  });
  const block = await db.roomUnavailability.findFirstOrThrow();
  const edit = await queued(() =>
    trainee().admin.updateRoomUnavailability({
      id: block.id,
      dayOfWeek: 2,
      startMin: 780,
      endMin: 840,
      reason: "Moved assembly",
    }),
  );
  expect(
    await db.roomUnavailability.findUnique({ where: { id: block.id } }),
  ).toEqual(block);
  await head().approval.decide({
    id: edit.id,
    approve: true,
    note: "New time confirmed",
  });
  expect(
    await db.roomUnavailability.findUnique({ where: { id: block.id } }),
  ).toMatchObject({
    dayOfWeek: 2,
    startMin: 780,
    endMin: 840,
    reason: "Moved assembly",
  });
  const removal = await queued(() =>
    trainee().admin.deleteRoomUnavailability({ id: block.id }),
  );
  expect(await db.roomUnavailability.count()).toBe(1);
  await admin().approval.decide({
    id: removal.id,
    approve: true,
    note: "Room reopened",
  });
  expect(await db.roomUnavailability.count()).toBe(0);
});

it("queues coordinator room available-slots changes until Admin/Head approval", async () => {
  const room = await db.room.create({ data: { name: "Lab allowlist" } });
  const slot = await db.timeSlot.create({
    data: { label: "Thursday T", dayOfWeek: 4, startMin: 970, endMin: 1015 },
  });
  const request = await queued(() =>
    trainee().admin.updateRoomAvailability({
      roomId: room.id,
      restrictToAllowedSlots: true,
      allowedSlotIds: [slot.id],
    }),
  );
  expect(
    await db.room.findUniqueOrThrow({ where: { id: room.id } }),
  ).toMatchObject({ restrictToAllowedSlots: false });
  expect(await db.roomAllowedSlot.count({ where: { roomId: room.id } })).toBe(
    0,
  );
  await head().approval.decide({
    id: request.id,
    approve: true,
    note: "Approved lab slot list",
  });
  expect(
    await db.room.findUniqueOrThrow({
      where: { id: room.id },
      include: { allowedSlots: { select: { slotId: true } } },
    }),
  ).toMatchObject({
    restrictToAllowedSlots: true,
    allowedSlots: [{ slotId: slot.id }],
  });
});

it("rejection of each room block request leaves availability unchanged", async () => {
  const room = await db.room.create({
    data: { name: "Rejected block requests" },
  });
  const block = await head().admin.createRoomUnavailability({
    roomId: room.id,
    dayOfWeek: 1,
    startMin: 60,
    endMin: 120,
  });
  for (const submit of [
    () =>
      trainee().admin.createRoomUnavailability({
        roomId: room.id,
        dayOfWeek: 2,
        startMin: 60,
        endMin: 120,
      }),
    () =>
      trainee().admin.updateRoomUnavailability({
        id: block.id,
        dayOfWeek: 3,
        startMin: 120,
        endMin: 180,
      }),
    () => trainee().admin.deleteRoomUnavailability({ id: block.id }),
  ]) {
    const request = await queued(submit);
    await head().approval.decide({
      id: request.id,
      approve: false,
      note: "Keep current availability",
    });
    expect(await db.roomUnavailability.findMany()).toEqual([block]);
    expect(
      await db.approvalRequest.findUnique({ where: { id: request.id } }),
    ).toMatchObject({ state: "REJECTED" });
  }
});

it("rejects invalid or conflicting coordinator blocks before creating requests", async () => {
  const room = await db.room.create({ data: { name: "Block preflight" } });
  const block = await admin().admin.createRoomUnavailability({
    roomId: room.id,
    dayOfWeek: 1,
    startMin: 60,
    endMin: 120,
  });
  await expect(
    trainee().admin.createRoomUnavailability({
      roomId: room.id,
      dayOfWeek: 1,
      startMin: 90,
      endMin: 150,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    trainee().admin.updateRoomUnavailability({
      id: block.id,
      dayOfWeek: 1,
      startMin: 120,
      endMin: 60,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    trainee().admin.deleteRoomUnavailability({ id: "missing" }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await db.approvalRequest.count()).toBe(0);
});

it.each(["VIEWER", "TUTOR", "CREW"] as const)(
  "forbids %s direct room block writes",
  async (role) => {
    const room = await db.room.create({ data: { name: "Restricted room" } });
    const block = await admin().admin.createRoomUnavailability({
      roomId: room.id,
      dayOfWeek: 1,
      startMin: 60,
      endMin: 120,
    });
    const caller = actor(`approval-${role.toLowerCase()}`, role);
    await expect(
      caller.admin.createRoomUnavailability({
        roomId: room.id,
        dayOfWeek: 2,
        startMin: 60,
        endMin: 120,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller.admin.updateRoomUnavailability({
        id: block.id,
        dayOfWeek: 2,
        startMin: 60,
        endMin: 120,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller.admin.deleteRoomUnavailability({ id: block.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.roomUnavailability.findMany()).toEqual([block]);
  },
);

it("forbids coordinator self-approval and detects stale block edit/remove targets", async () => {
  const room = await db.room.create({ data: { name: "Stale block" } });
  const block = await admin().admin.createRoomUnavailability({
    roomId: room.id,
    dayOfWeek: 1,
    startMin: 60,
    endMin: 120,
  });
  const edit = await queued(() =>
    trainee().admin.updateRoomUnavailability({
      id: block.id,
      dayOfWeek: 2,
      startMin: 120,
      endMin: 180,
    }),
  );
  const removal = await queued(() =>
    trainee().admin.deleteRoomUnavailability({ id: block.id }),
  );
  await expect(
    trainee().approval.decide({
      id: edit.id,
      approve: true,
      note: "Attempt self approval",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await head().admin.updateRoomUnavailability({
    id: block.id,
    dayOfWeek: 3,
    startMin: 180,
    endMin: 240,
  });
  for (const request of [edit, removal]) {
    await expect(
      admin().approval.decide({
        id: request.id,
        approve: true,
        note: "Outdated",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      await db.approvalRequest.findUnique({ where: { id: request.id } }),
    ).toMatchObject({ state: "PENDING" });
  }
  expect(
    await db.roomUnavailability.findUnique({ where: { id: block.id } }),
  ).toMatchObject({ dayOfWeek: 3, startMin: 180, endMin: 240 });
});

it("revalidates booking conflicts at approval and does not reserve proposed times", async () => {
  const room = await db.room.create({
    data: { name: "Booking after proposal" },
  });
  const block = await admin().admin.createRoomUnavailability({
    roomId: room.id,
    dayOfWeek: 1,
    startMin: 60,
    endMin: 120,
  });
  const request = await queued(() =>
    trainee().admin.updateRoomUnavailability({
      id: block.id,
      dayOfWeek: 2,
      startMin: 120,
      endMin: 180,
    }),
  );
  const tutor = await db.tutor.create({
    data: { englishName: "Synthetic room tutor" },
  });
  await db.pairing.create({
    data: {
      scheduleConfirmed: true,
      termId: "approval-term",
      tutorId: tutor.id,
      roomId: room.id,
      subject: "Math",
      dayOfWeek: 2,
      startMin: 120,
      endMin: 180,
    },
  });
  await expect(
    admin().approval.decide({
      id: request.id,
      approve: true,
      note: "Now conflicting",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    await db.roomUnavailability.findUnique({ where: { id: block.id } }),
  ).toEqual(block);
  expect(
    await db.approvalRequest.findUnique({ where: { id: request.id } }),
  ).toMatchObject({ state: "PENDING" });
  // The same conflict is caught before a fresh request enters the queue.
  await expect(
    trainee().admin.createRoomUnavailability({
      roomId: room.id,
      dayOfWeek: 2,
      startMin: 120,
      endMin: 180,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("queues coordinator changes without live writes and deduplicates retries", async () => {
  const request = await queued(() =>
    trainee().admin.createRoom({ name: "Training Room" }),
  );
  const again = await queued(() =>
    trainee().admin.createRoom({ name: "Training Room" }),
  );
  expect(again.id).toBe(request.id);
  expect(await db.room.count()).toBe(0);
  expect(await db.approvalRequest.count()).toBe(1);
  expect(await db.auditLog.findMany()).toMatchObject([
    {
      kind: "SUBMISSION",
      userId: "approval-coordinator",
      userName: "Alex Newcomer",
      approvalId: request.id,
    },
  ]);
  expect(
    (await db.notification.findMany()).map((n) => n.userId).sort(),
  ).toEqual(["approval-admin"]);
});

it("validates input and refuses arbitrary operations before queuing", async () => {
  await expect(trainee().admin.createRoom({ name: "" })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(
    parseProposal("admin.setUserRole", {
      userId: "approval-coordinator",
      role: "HEAD",
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(parseProposal("__proto__", {})).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await db.approvalRequest.count()).toBe(0);
});

it("approves and applies exactly once with separate requester and reviewer evidence", async () => {
  const request = await queued(() =>
    trainee().admin.createRoom({ name: "Training Room" }),
  );
  await head().approval.decide({
    id: request.id,
    approve: true,
    note: "Room booking confirmed.",
  });
  expect(await db.room.count({ where: { name: "Training Room" } })).toBe(1);
  expect(
    await db.approvalRequest.findUnique({ where: { id: request.id } }),
  ).toMatchObject({
    state: "APPROVED",
    reviewerId: "approval-head",
    reviewNote: "Room booking confirmed.",
  });
  const history = await admin().admin.auditLog({ approvalId: request.id });
  expect(history.map((e) => [e.kind, e.userId])).toEqual(
    expect.arrayContaining([
      ["SUBMISSION", "approval-coordinator"],
      ["DECISION", "approval-head"],
      ["ACTION", "approval-head"],
    ]),
  );
  await expect(
    admin().approval.decide({
      id: request.id,
      approve: true,
      note: "Second review",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.room.count()).toBe(1);
});

it("rejects with feedback without applying the proposal", async () => {
  const request = await queued(() =>
    trainee().admin.createRoom({ name: "Training Room" }),
  );
  await admin().approval.decide({
    id: request.id,
    approve: false,
    note: "Check room availability first.",
  });
  expect(await db.room.count()).toBe(0);
  expect((await trainee().approval.list({})).rows[0]).toMatchObject({
    state: "REJECTED",
    reviewNote: "Check room availability first.",
  });
  expect(
    await db.notification.findFirst({
      where: { userId: "approval-coordinator" },
    }),
  ).toMatchObject({ title: "Change rejected" });
});

it("requires review notes and forbids coordinator approval or another user's withdrawal", async () => {
  const request = await queued(() =>
    trainee().admin.createRoom({ name: "Training Room" }),
  );
  await expect(
    trainee().approval.decide({
      id: request.id,
      approve: true,
      note: "Self review",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    admin().approval.decide({ id: request.id, approve: true, note: " " }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    actor("approval-other").approval.cancel({ id: request.id }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(
    (
      await actor("approval-other").approval.list({
        requesterId: "approval-coordinator",
      })
    ).total,
  ).toBe(0);
  await trainee().approval.cancel({ id: request.id });
  await expect(
    admin().approval.decide({
      id: request.id,
      approve: true,
      note: "Too late",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("blocks self-approval even after the requester is promoted", async () => {
  const request = await queued(() =>
    trainee().admin.createRoom({ name: "Training Room" }),
  );
  await db.user.update({
    where: { id: "approval-coordinator" },
    data: { role: "ADMIN" },
  });
  await expect(
    trainee().approval.decide({
      id: request.id,
      approve: true,
      note: "Now an admin",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("uses current database roles and suspension state instead of stale session claims", async () => {
  await expect(
    actor("approval-coordinator", "HEAD").admin.setUserRole({
      userId: "approval-other",
      role: "ADMIN",
      confirmPassword: "secret",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.user.update({
    where: { id: "approval-admin" },
    data: { role: "COORDINATOR" },
  });
  const request = await queued(() =>
    admin().admin.createRoom({ name: "Demoted admin proposal" }),
  );
  await db.user.update({
    where: { id: "approval-admin" },
    data: { suspendedAt: new Date() },
  });
  await expect(
    head().approval.decide({ id: request.id, approve: true, note: "Approve" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    admin().admin.createRoom({ name: "Forbidden" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("scopes requester options to current reviewers across account/role changes", async () => {
  await queued(() =>
    trainee().admin.createRoom({ name: "Coordinator proposal" }),
  );
  await queued(() =>
    actor("approval-other").admin.createRoom({ name: "Other proposal" }),
  );
  for (const reviewer of [head(), admin()]) {
    const queue = await reviewer.approval.list();
    expect(queue.canReview).toBe(true);
    expect(queue.requesters.map((u) => u.id).sort()).toEqual([
      "approval-coordinator",
      "approval-other",
    ]);
  }
  const ownQueue = await trainee().approval.list({
    requesterId: "approval-other",
  });
  expect(ownQueue).toMatchObject({
    total: 1,
    canReview: false,
    requesters: [],
  });
  expect(ownQueue.rows[0]?.requesterId).toBe("approval-coordinator");
  await expect(trainee().approval.requesters()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await db.user.update({
    where: { id: "approval-admin" },
    data: { role: "COORDINATOR" },
  });
  // Deliberately retain the former ADMIN session claim: current DB authorization wins.
  expect(await admin().approval.list()).toMatchObject({
    canReview: false,
    requesters: [],
    total: 0,
  });
  await expect(admin().approval.requesters()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});

it("paginates history and resolves scoped deep links independently of list filters", async () => {
  const base = await queued(() =>
    trainee().admin.createRoom({ name: "History proposal" }),
  );
  const states = ["PENDING", "APPROVED", "REJECTED", "CANCELLED"] as const;
  // These immutable history fixtures exercise query pagination without repeated writes.
  await db.approvalRequest.createMany({
    data: Array.from({ length: 30 }, (_, i) => ({
      ...base,
      id: `history-${i}`,
      state: states[i % states.length]!,
      payload: base.payload as Prisma.InputJsonValue,
      targets: base.targets as Prisma.InputJsonValue,
      createdAt: new Date(Date.UTC(2026, 8, 1, 0, i)),
    })),
  });
  const first = await trainee().approval.list({ page: 0 });
  const second = await trainee().approval.list({ page: 1 });
  expect(first.rows).toHaveLength(25);
  expect(second.rows).toHaveLength(6);
  expect(new Set([...first.rows, ...second.rows].map((r) => r.id)).size).toBe(
    31,
  );
  for (const state of states) {
    const queue = await trainee().approval.list({ state });
    expect(queue.total).toBeGreaterThan(0);
    expect(queue.rows.every((row) => row.state === state)).toBe(true);
  }
  for (const caller of [head(), admin(), trainee()]) {
    const detail = await caller.approval.list({
      requestId: "history-1",
      state: "PENDING",
      page: 99,
      requesterId: "approval-other",
    });
    expect(detail).toMatchObject({
      total: 1,
      rows: [{ id: "history-1", state: "APPROVED" }],
    });
  }
  expect(
    await actor("approval-other").approval.list({
      requestId: "history-1",
      requesterId: "approval-coordinator",
    }),
  ).toMatchObject({ total: 0, rows: [] });
});

it.each(["TUTOR", "VIEWER", "CREW"] as const)(
  "refuses management proposals and scopes membership requests to their %s owner",
  async (role) => {
    const userId = `approval-${role.toLowerCase()}`;
    const user = actor(userId, role);
    await expect(
      user.admin.createRoom({ name: "Forbidden" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const otherRequest = await queued(() =>
      trainee().admin.createRoom({ name: "Private management proposal" }),
    );
    const ownRequest = await user.account.requestMemberships({
      rank: "NONE",
      viewer: false,
      tutor: false,
      tutee: false,
      translator: true,
      crew: false,
    });
    // Self-service requests expose only the owner's history, never the review queue.
    const ownQueue = await user.approval.list({
      requesterId: "approval-coordinator",
    });
    expect(ownQueue).toMatchObject({
      total: 1,
      canReview: false,
      headReviewer: false,
      requesters: [],
      rows: [{ id: ownRequest.id, requesterId: userId, state: "PENDING" }],
    });
    expect(
      await user.approval.list({ requestId: otherRequest.id }),
    ).toMatchObject({ total: 0, rows: [] });
    await expect(user.approval.requesters()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      user.approval.decide({
        id: ownRequest.id,
        approve: true,
        note: "Self review is forbidden",
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(
      await db.user.findUniqueOrThrow({ where: { id: userId } }),
    ).toMatchObject({ canTranslate: false });
  },
);

it("detects changed target records and a program rollover", async () => {
  const room = await db.room.create({ data: { name: "Original" } });
  const request = await queued(() =>
    trainee().admin.updateRoom({ id: room.id, name: "Proposed" }),
  );
  await admin().admin.updateRoom({ id: room.id, name: "Updated by admin" });
  await expect(
    head().approval.decide({
      id: request.id,
      approve: true,
      note: "Stale review",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const second = await queued(() =>
    trainee().admin.createRoom({ name: "New term room" }),
  );
  await db.term.update({
    where: { id: "approval-term" },
    data: { quarter: "Q2" },
  });
  await expect(
    head().approval.decide({
      id: second.id,
      approve: true,
      note: "Stale term",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("rolls back a failed domain mutation and leaves the request pending", async () => {
  const request = await queued(() =>
    trainee().admin.createRoom({ name: "Already exists" }),
  );
  // Competing creation happens after queueing, so replay fails uniqueness and rolls back cleanly.
  await db.room.create({ data: { name: "Already exists" } });
  await expect(
    admin().approval.decide({
      id: request.id,
      approve: true,
      note: "Check uniqueness",
    }),
  ).rejects.toThrow();
  expect(
    await db.approvalRequest.findUnique({ where: { id: request.id } }),
  ).toMatchObject({ state: "PENDING", reviewerId: null });
  expect(await db.auditLog.count({ where: { kind: "DECISION" } })).toBe(0);
  expect(databaseScope.getStore()).toBeUndefined();
});

it("serializes competing approvals without double application", async () => {
  const request = await queued(() =>
    trainee().admin.createRoom({ name: "One room" }),
  );
  const results = await Promise.allSettled([
    admin().approval.decide({
      id: request.id,
      approve: true,
      note: "First reviewer",
    }),
    head().approval.decide({
      id: request.id,
      approve: true,
      note: "Second reviewer",
    }),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(await db.room.count()).toBe(1);
  expect(
    await db.auditLog.count({
      where: { kind: "DECISION", approvalId: request.id },
    }),
  ).toBe(1);
});

it("queues translation publishing and detects edits to compound-key targets", async () => {
  // Both editors have explicit Translator grants; the reviewer needs no editing grant.
  await db.user.updateMany({
    where: { id: { in: ["approval-coordinator", "approval-admin"] } },
    data: { canTranslate: true },
  });
  await trainee().localization.setString({
    locale: "en",
    key: "approvals.title",
    value: "Training approvals",
  });
  const draft = await db.translationDraft.findFirstOrThrow();
  const request = await queued(() =>
    trainee().translationReview.decide({
      id: draft.id,
      approve: true,
      expectedUpdatedAt: draft.updatedAt,
    }),
  );
  expect(await db.messageOverride.count()).toBe(0);
  await admin().localization.setString({
    locale: "en",
    key: "approvals.title",
    value: "Admin approvals",
  });
  await expect(
    head().approval.decide({
      id: request.id,
      approve: true,
      note: "Stale translation",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("keeps every policy operation tied to an actual mutation", () => {
  const procedures = appRouter._def.procedures as unknown as Record<
    string,
    AnyTRPCProcedure
  >;
  for (const operation of Object.keys(APPROVAL_OPERATIONS))
    expect(procedures[operation]?._def.type, operation).toBe("mutation");
});

it("applies a nested transaction and its helper audit records as one decision", async () => {
  const tutor = await db.tutor.create({
    data: { englishName: "Training Tutor" },
  });
  const student = await db.tutee.create({
    data: { englishName: "Training Student" },
  });
  const slot = await db.timeSlot.create({
    data: {
      label: "Monday training",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
    },
  });
  const pairing = await db.pairing.create({
    data: {
      scheduleConfirmed: true,
      tutorId: tutor.id,
      termId: "approval-term",
      subject: "Math",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
      timeSlotId: slot.id,
    },
  });
  const physics = await db.subject.create({ data: { name: "Physics" } });
  await db.tutorQualification.create({
    data: {
      tutorId: tutor.id,
      subjectId: physics.id,
      approvedById: "approval-admin",
      grants: { create: { subjectId: physics.id } },
    },
  });
  const request = await queued(() =>
    trainee().admin.updatePairing({
      id: pairing.id,
      tutorId: tutor.id,
      timeSlotId: slot.id,
      subject: "Physics",
      tuteeIds: [student.id],
    }),
  );
  await admin().approval.decide({
    id: request.id,
    approve: true,
    note: "Roster checked",
  });
  expect(
    await db.pairing.findUnique({
      where: { id: pairing.id },
      include: { tutees: true },
    }),
  ).toMatchObject({ subject: "Physics", tutees: [{ tuteeId: student.id }] });
  expect(databaseScope.getStore()).toBeUndefined();
});

it("lets a different Admin apply a legacy chair decision with its original panel evidence", async () => {
  const tutor = await db.tutor.create({
    data: { englishName: "Admin Chair" },
  });
  await db.user.create({
    data: { emailVerifiedAt: new Date(),
      id: "approval-interview-chair",
      email: "interview-chair@example.test",
      role: "ADMIN",
      tutorId: tutor.id,
    },
  });
  const application = await db.tutorApplication.create({
    data: {
      name: "Interview Applicant",
      email: "applicant@example.test",
      status: "INTERVIEW",
    },
  });
  await db.interviewAssignment.create({
    data: { applicationId: application.id, tutorId: tutor.id, isHead: true },
  });
  const subject = await db.subject.create({
    data: { name: "Interview mathematics" },
  });
  await db.applicationSubjectIntent.create({
    data: { applicationId: application.id, subjectId: subject.id },
  });
  await db.tutorQualification.create({
    data: {
      tutorId: tutor.id,
      subjectId: subject.id,
      approvedById: "approval-admin",
      grants: { create: { subjectId: subject.id } },
    },
  });
  // A four-person qualified panel ties 2–2. The chair's choice must survive Head review.
  for (let index = 0; index < 3; index++) {
    const member = await db.tutor.create({
      data: { englishName: "Panel " + index, status: "ACTIVE" },
    });
    await db.user.create({
      data: { emailVerifiedAt: new Date(),
        email: "panel-" + index + "@example.test",
        role: "TUTOR",
        tutorId: member.id,
      },
    });
    await db.interviewAssignment.create({
      data: { applicationId: application.id, tutorId: member.id },
    });
    await db.interviewVote.create({
      data: {
        applicationId: application.id,
        tutorId: member.id,
        accept: index < 2,
      },
    });
  }
  await db.interviewVote.create({
    data: { applicationId: application.id, tutorId: tutor.id, accept: false },
  });
  await db.policyDocument.upsert({
    where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
    create: {
      slug: "tutor-policy",
      locale: "en",
      title: "Approval tutor policy",
      body: "Approval tutor policy body",
      version: "1",
    },
    update: {},
  });
  const tutorPolicy = await currentPolicy(db, "tutor-policy");
  await db.policyAcceptance.create({
    data: {
      userId: "approval-interview-chair",
      slug: "tutor-policy",
      revision: tutorPolicy.revision,
      snapshot: tutorPolicy.documents,
      signature: "Approval Interview Chair",
    },
  });
  const request = await legacyProposal("tutor.decideInterview", {
    applicationId: application.id, accept: false,
    comment: "More preparation needed", expectedUpdatedAt: application.updatedAt,
  }, "approval-interview-chair");
  expect(
    await db.tutorApplication.findUnique({ where: { id: application.id } }),
  ).toMatchObject({ status: "INTERVIEW" });
  await expect(
    trainee().approval.decide({
      id: request.id,
      approve: true,
      note: "Coordinator cannot decide participation changes",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(
    await db.approvalRequest.findUniqueOrThrow({ where: { id: request.id } }),
  ).toMatchObject({ state: "PENDING", reviewerId: null });
  expect(
    await db.tutorApplication.findUnique({ where: { id: application.id } }),
  ).toMatchObject({ status: "INTERVIEW" });
  await admin().approval.decide({
    id: request.id,
    approve: true,
    note: "Reviewed interview evidence",
  });
  expect(
    await db.tutorApplication.findUnique({ where: { id: application.id } }),
  ).toMatchObject({
    status: "REJECTED",
    decidedByTutorId: tutor.id,
    decisionComment: "More preparation needed",
  });
});

it("filters all actor IDs including deleted users, combined decisions, dates and cursor pages", async () => {
  const date = new Date("2026-09-09T10:00:00Z");
  await db.auditLog.createMany({
    data: Array.from({ length: 105 }, (_, i) => ({
      id: `history-${String(i).padStart(3, "0")}`,
      userId: "deleted-user",
      userName: "Alex Newcomer",
      kind: "DECISION",
      operation: "admin.reviewCard",
      action: "Reviewed attendance appeal",
      entity: "Card",
      createdAt: date,
    })),
  });
  await db.auditLog.create({
    data: {
      userId: "approval-coordinator",
      userName: "Alex Newcomer",
      action: "Other user",
      entity: "Card",
      createdAt: date,
    },
  });
  const filter = {
    userId: "deleted-user",
    kind: "DECISION" as const,
    operation: "admin.reviewCard",
    entity: "Card",
    search: "ATTENDANCE",
    from: new Date("2026-09-09"),
    until: new Date("2026-09-10"),
  };
  const first = await admin().admin.auditLog(filter);
  const next = await admin().admin.auditLog({
    ...filter,
    cursor: first.at(-1)!.id,
  });
  expect(first).toHaveLength(100);
  expect(next).toHaveLength(5);
  expect(new Set([...first, ...next].map((e) => e.id)).size).toBe(105);
  expect(await admin().admin.auditLog({ ...filter, until: date })).toHaveLength(
    0,
  );
  expect((await admin().admin.auditFilterOptions()).users).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "deleted-user",
        label: "Alex Newcomer",
        former: true,
      }),
      expect.objectContaining({
        id: "approval-coordinator",
        label: "Alex Newcomer",
        former: false,
      }),
    ]),
  );
});

it("logs participant actions without secrets and masks decision details from viewers", async () => {
  const notification = await db.notification.create({
    data: { userId: "approval-tutor", title: "Private notification" },
  });
  await actor("approval-tutor", "TUTOR").notification.markRead({
    id: notification.id,
  });
  expect(
    await db.auditLog.findFirst({ where: { userId: "approval-tutor" } }),
  ).toMatchObject({
    kind: "ACTION",
    operation: "notification.markRead",
    details: { actorRole: "TUTOR", outcome: "APPLIED", evidenceVersion: 1 },
  });
  await db.auditLog.create({
    data: {
      action: "Review",
      entity: "Card",
      details: { note: "Private review note" },
      undoData: { private: true },
    },
  });
  const rows = await actor("approval-viewer", "VIEWER").admin.auditLog({});
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row).toMatchObject({ details: null, undoData: null });
  }
  expect(JSON.stringify(rows)).not.toContain("Private review note");
});

// Promotion must use live authority; immutable requester evidence remains unchanged.
it("lets the current Head approve their own earlier proposal exactly once", async () => {
  const request = await queued(() => trainee().admin.createRoom({ name: "Head room" }));
  await db.user.update({ where: { id: "approval-head" }, data: { role: "ADMIN" } });
  await db.user.update({ where: { id: "approval-coordinator" }, data: { role: "HEAD" } });
  expect(await trainee().approval.list()).toMatchObject({ canReview: true, headReviewer: true });
  await expect(trainee().approval.decide({ id: request.id, approve: true, note: " " })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await trainee().approval.decide({ id: request.id, approve: true, note: "Checked as current Head" });
  expect(await db.room.count({ where: { name: "Head room" } })).toBe(1);
  expect(await db.approvalRequest.findUnique({ where: { id: request.id } })).toMatchObject({
    state: "APPROVED", requesterId: "approval-coordinator", reviewerId: "approval-coordinator",
  });
  expect(await db.auditLog.findFirst({ where: { approvalId: request.id, kind: "DECISION" } })).toMatchObject({
    userId: "approval-coordinator", details: { requesterId: "approval-coordinator" },
  });
  await expect(trainee().approval.decide({ id: request.id, approve: true, note: "Again" })).rejects.toMatchObject({ code: "CONFLICT" });
});

it.each(["ADMIN", "COORDINATOR", "SUSPENDED"])("blocks former Head self-review after %s", async (state) => {
  const request = await queued(() => trainee().admin.createRoom({ name: "No authority" }));
  await db.user.update({ where: { id: "approval-coordinator" }, data: state === "SUSPENDED" ? { role: "HEAD", suspendedAt: new Date() } : { role: state as "ADMIN" | "COORDINATOR" } });
  await expect(actor("approval-coordinator", "HEAD").approval.decide({ id: request.id, approve: true, note: "Old cookie" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.room.count()).toBe(0);
});

it("re-evaluates an old pending authority snapshot and records the policy cutover without rewriting evidence", async () => {
  const request = await legacyProposal("admin.createRoom", { name: "Legacy review" });
  await db.user.create({ data: { emailVerifiedAt: new Date(), id: "approval-new-reviewer", email: "new-reviewer@example.test", role: "ADMIN" } });
  const reviewer = actor("approval-new-reviewer", "ADMIN");
  expect((await reviewer.approval.list({ requestId: request.id })).rows[0]).toMatchObject({ canDecide: true, reviewerRoles: ["ADMIN", "HEAD"] });
  await expect(admin().approval.decide({ id: request.id, approve: true, note: "Still cannot self-review" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await reviewer.approval.decide({ id: request.id, approve: true, note: "Reviewed under current policy" });
  expect(await db.approvalRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({
    state: "APPROVED", targets: request.targets, payload: request.payload, fingerprint: request.fingerprint,
  });
  expect(await db.auditLog.findFirstOrThrow({ where: { approvalId: request.id, kind: "DECISION" } })).toMatchObject({
    details: { submittedPolicyVersion: 1, reviewPolicyVersion: 2, reviewerRole: "ADMIN" },
  });
});

it("uses Head fallback when no other active Admin is eligible, without notifying the requester", async () => {
  await notifyAdmins({ title: "Admin's request" }, { exclude: "approval-admin" });
  expect((await db.notification.findMany({ where: { title: "Admin's request" } })).map((row) => row.userId)).toEqual(["approval-head"]);
  await db.user.update({ where: { id: "approval-admin" }, data: { suspendedAt: new Date() } });
  const request = await queued(() => trainee().admin.createRoom({ name: "Fallback room" }));
  expect((await db.notification.findMany({ where: { link: `/admin/approvals?request=${request.id}` } })).map((row) => row.userId)).toEqual(["approval-head"]);
  await head().approval.decide({ id: request.id, approve: true, note: "Head retains Admin review" });
  expect(await db.room.count()).toBe(1);
});

it("#1459: approval.cancel avoids existence oracles and advisory-lock contention for non-requesters while preserving requester cancellation", async () => {
  await db.user.create({
    data: {
      emailVerifiedAt: new Date(),
      id: "approval-student",
      role: "STUDENT",
      name: "Sam Student",
      email: "approval-student@example.test",
    },
  });

  const pendingRequest = await queued(() =>
    trainee().admin.createRoom({ name: "Pending oracle room" }),
  );
  const approvedRequest = await queued(() =>
    trainee().admin.createRoom({ name: "Approved oracle room" }),
  );
  await head().approval.decide({
    id: approvedRequest.id,
    approve: true,
    note: "Approved before probe",
  });

  const captureError = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      expect(error).toBeInstanceOf(TRPCError);
      const trpcError = error as TRPCError;
      return { code: trpcError.code, message: trpcError.message };
    }
    throw new Error("Expected approval.cancel to reject with TRPCError");
  };

  // Wrap db in a local non-mutating Proxy for probers so we prove zero transactions
  // and zero raw/advisory-lock calls without mutating the shared db Proxy or parking
  // an interactive transaction across single-backend PGlite queries.
  const observedOps: string[] = [];
  const observedDb = new Proxy(db, {
    get(target, prop) {
      if (
        prop === "$transaction" ||
        prop === "$executeRaw" ||
        prop === "$queryRaw"
      ) {
        observedOps.push(prop);
      }
      return Reflect.get(target, prop, target) as unknown;
    },
  });
  const proberCaller = (id: string, role: Session["role"]) =>
    createCaller({
      db: observedDb,
      headers: new Headers(),
      session: {
        user: { id, name: "Cookie name", email: `${id}@example.test` },
        role,
        tutorId: null,
        sessionVersion: 0,
        historyAccessRevision: 0,
        expires: "2099-01-01T00:00:00Z",
      },
    });

  const probers = [
    proberCaller("approval-student", "STUDENT"),
    proberCaller("approval-viewer", "VIEWER"),
    proberCaller("approval-other", "COORDINATOR"),
    proberCaller("approval-admin", "ADMIN"),
  ];

  for (const prober of probers) {
    observedOps.length = 0;
    const missingErr = await captureError(() =>
      prober.approval.cancel({ id: "nonexistent-approval-id" }),
    );
    const pendingErr = await captureError(() =>
      prober.approval.cancel({ id: pendingRequest.id }),
    );
    const approvedErr = await captureError(() =>
      prober.approval.cancel({ id: approvedRequest.id }),
    );
    expect(missingErr.code).toBe("FORBIDDEN");
    expect(pendingErr).toEqual(missingErr);
    expect(approvedErr).toEqual(missingErr);
    expect(observedOps).toEqual([]);
  }

  expect(
    await db.approvalRequest.findUnique({ where: { id: pendingRequest.id } }),
  ).toMatchObject({ state: "PENDING" });

  // Legitimate requester cancellation (both Coordinator and self-service Student) works cleanly.
  await expect(
    trainee().approval.cancel({ id: pendingRequest.id }),
  ).resolves.toEqual({ ok: true });
  expect(
    await db.approvalRequest.findUnique({ where: { id: pendingRequest.id } }),
  ).toMatchObject({ state: "CANCELLED" });
  await expect(
    trainee().approval.cancel({ id: pendingRequest.id }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: "This request has already been decided.",
  });

  const studentCaller = actor("approval-student", "STUDENT");
  const studentMembershipReq = await studentCaller.account.requestMemberships({
    rank: "NONE",
    viewer: false,
    tutor: false,
    tutee: false,
    translator: true,
    crew: false,
  });
  await expect(
    studentCaller.approval.cancel({ id: studentMembershipReq.id }),
  ).resolves.toEqual({ ok: true });
  expect(
    await db.approvalRequest.findUnique({
      where: { id: studentMembershipReq.id },
    }),
  ).toMatchObject({ state: "CANCELLED" });
});

it("blocks Coordinators from queueing HEAD-targeted account/departure proposals and prevents regular Admins from rejecting HEAD-targeted requests", async () => {
  const headUser = await db.user.findUniqueOrThrow({
    where: { id: "approval-head" },
    select: { id: true, profileVersion: true },
  });
  const headTutor = await db.tutor.create({
    data: { englishName: "Head Linked Tutor" },
  });
  await db.user.update({
    where: { id: headUser.id },
    data: { tutorId: headTutor.id },
  });

  // Coordinator cannot queue any HEAD-protected operation targeting HEAD.
  await expect(
    trainee().departure.setState({
      userId: headUser.id,
      action: "GRADUATED",
      explanation: "Unauthorized coordinator departure",
      expectedRevision: 0,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    trainee().admin.updateAccountProfile({
      userId: headUser.id,
      name: "Forged Head",
      firstName: "Forged",
      lastName: "Head",
      alternativeNames: null,
      expectedProfileVersion: headUser.profileVersion,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    trainee().admin.updateAccountUsername({
      userId: headUser.id,
      username: "forgedhead",
      expectedProfileVersion: headUser.profileVersion,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    trainee().admin.updateAccountAcademics({
      userId: headUser.id,
      status: "REPORTED",
      gradeLevel: 12,
      expectedProfileVersion: headUser.profileVersion,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    trainee().admin.setCrewStatus({
      userId: headUser.id,
      status: "ACTIVE",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    trainee().admin.setUserCanTranslate({
      userId: headUser.id,
      canTranslate: true,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    trainee().admin.updateTutor({
      id: headTutor.id,
      firstName: "Head",
      lastName: "Linked",
      status: "ACTIVE",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.approvalRequest.count()).toBe(0);

  // HEAD can submit their own self-service departure request without DoS from Coordinator,
  // and regular ADMIN cannot view canDecide: true, approve, OR reject it.
  const headDepartureReq = await head().departure.request({
    action: "GRADUATED",
    explanation: "Graduating Head",
    expectedRevision: 0,
  });
  const adminListed = await admin().approval.list({
    requestId: headDepartureReq.id,
  });
  expect(adminListed.rows[0]).toMatchObject({
    id: headDepartureReq.id,
    reviewerRoles: ["HEAD"],
    canDecide: false,
  });
  await expect(
    admin().approval.decide({
      id: headDepartureReq.id,
      approve: true,
      note: "Admin cannot approve Head departure",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    admin().approval.decide({
      id: headDepartureReq.id,
      approve: false,
      note: "Admin cannot reject Head departure",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(
    await db.approvalRequest.findUnique({ where: { id: headDepartureReq.id } }),
  ).toMatchObject({ state: "PENDING" });

  // HEAD retains review authority to decide the request.
  await expect(
    head().approval.decide({
      id: headDepartureReq.id,
      approve: false,
      note: "Head closes own request",
    }),
  ).resolves.toMatchObject({ state: "REJECTED" });
});
