import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ParticipantConsolidation, SessionNotice, SessionResponseExecution } from "../../generated/prisma";
import type { DomainDb } from "./transactions";

const transport = vi.hoisted(() => ({
  send: vi.fn(),
  configured: vi.fn(),
  mark: vi.fn(),
  lock: vi.fn(),
  ensure: vi.fn(),
  sweep: vi.fn(),
  owned: vi.fn(),
  findAccountPolicy: vi.fn(),
  queryRaw: vi.fn(),
  updateMany: vi.fn(),
}));
vi.mock("~/server/db", () => ({
  db: {
    $queryRaw: transport.queryRaw,
    sessionNotice: {
      updateMany: transport.updateMany,
    },
  },
}));
vi.mock("~/server/email/sender", () => ({ emailSender: { send: transport.send }, isEmailConfigured: transport.configured }));
vi.mock("~/server/session-planning", () => ({
  ensureSessionPlanningWindow: transport.ensure,
  lockSessionPlanning: transport.lock,
  markSessionResponseDelivered: transport.mark,
  sweepSessionPlanning: transport.sweep,
}));
vi.mock("~/server/student-ownership", () => ({ ownedStudentIds: transport.owned }));
vi.mock("~/server/policy-acceptance", () => ({
  findAccountPolicy: transport.findAccountPolicy,
}));
import {
  admitSessionNotice,
  canDeliverSessionNoticeToAccount,
  deliverSessionNotices,
  drainSessionNoticeQueue,
  finishSessionNotice,
  resolveSessionNoticeDestination,
  resolveSessionNoticeRecipientRole,
  resolveSessionPlanningWakeAfterTick,
  retrySessionNotice,
  startSessionPlanningWorker,
  stopSessionPlanningWorker,
  wakeSessionPlanningWorker,
} from "./session-planning-delivery";
import { db } from "~/server/db";
import { setPgListenerConnectedForTest } from "./realtime/notify-bus";
import { resetRateLimitsForTest } from "./rate-limit";

const workerState = globalThis as typeof globalThis & {
  sessionPlanningWorker?: ReturnType<typeof setInterval>;
  sessionPlanningWorkerToken?: symbol;
  sessionPlanningShutdown?: boolean;
  sessionPlanningActiveTick?: Promise<void>;
  sessionPlanningRunning?: boolean;
  sessionPlanningNextIdleProbeAt?: number;
  sessionPlanningNextPrepAt?: number;
  sessionPlanningWakeGeneration?: number;
  sessionPlanningPrepWakeGeneration?: number;
  sessionPlanningWakePending?: boolean;
  sessionPlanningInitialTimer?: ReturnType<typeof setTimeout>;
  sessionPlanningFollowUpTimer?: ReturnType<typeof setTimeout>;
  sessionPlanningRunNow?: () => void;
};

const now = new Date("2026-10-29T04:00:00Z");
beforeEach(() => {
  vi.resetAllMocks();
  resetRateLimitsForTest();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv("AUTH_URL", "https://school.example.test");
  transport.configured.mockReturnValue(true);
  transport.send.mockResolvedValue(undefined);
  transport.owned.mockResolvedValue(["tutee-1"]);
  transport.findAccountPolicy.mockResolvedValue({ id: "pa-1" });
  transport.ensure.mockResolvedValue(undefined);
  transport.sweep.mockResolvedValue(undefined);
  transport.queryRaw.mockResolvedValue([]);
  transport.updateMany.mockResolvedValue({ count: 0 });
});
afterEach(async () => {
  await stopSessionPlanningWorker();
  if (workerState.sessionPlanningWorker) {
    clearInterval(workerState.sessionPlanningWorker);
  }
  if (workerState.sessionPlanningInitialTimer) {
    clearTimeout(workerState.sessionPlanningInitialTimer);
  }
  if (workerState.sessionPlanningFollowUpTimer) {
    clearTimeout(workerState.sessionPlanningFollowUpTimer);
  }
  delete workerState.sessionPlanningWorker;
  delete workerState.sessionPlanningWorkerToken;
  delete workerState.sessionPlanningShutdown;
  delete workerState.sessionPlanningActiveTick;
  delete workerState.sessionPlanningRunning;
  delete workerState.sessionPlanningNextIdleProbeAt;
  delete workerState.sessionPlanningNextPrepAt;
  delete workerState.sessionPlanningWakeGeneration;
  delete workerState.sessionPlanningPrepWakeGeneration;
  delete workerState.sessionPlanningWakePending;
  delete workerState.sessionPlanningInitialTimer;
  delete workerState.sessionPlanningFollowUpTimer;
  delete workerState.sessionPlanningRunNow;
  delete (db.sessionNotice as unknown as { findFirst?: unknown }).findFirst;
  setPgListenerConnectedForTest(false);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function fixture() {
  const responseExecutions = new Map<string, SessionResponseExecution>();
  const participantExecutions = new Map<string, ParticipantConsolidation>();
  const notice: SessionNotice = {
    id: "notice-1", dedupeKey: "offer-1:response-1", requestId: "request-1", offerId: "offer-1", responseId: "response-1",
    recipientUserId: "user-1", recipientEmail: "recipient@example.test", event: "proposed",
    context: { isActionable: true, stage: "A", startsAt: "2026-11-02T04:00:00.000Z", endsAt: "2026-11-02T04:45:00.000Z", timeZone: "Asia/Shanghai" },
    priority: 100, status: "PENDING", attempts: 0, availableAt: now, leaseUntil: new Date(now.getTime() + 300_000),
    attemptId: null, attemptStartedAt: null, acceptedAt: null, completedAt: null, lastError: null, createdAt: now, updatedAt: now,
  };
  const response = {
    id: "response-1", actorKey: "tutee:tutee-1", actorUserId: "user-1", state: "PENDING", offerId: "offer-1",
    offer: { requestId: "request-1", date: "2026-11-02", startsAt: new Date("2026-11-02T04:00:00Z"), endsAt: new Date("2026-11-02T04:45:00Z"), cutoffAt: new Date("2026-11-02T04:00:00Z"), request: { kind: "RESCHEDULE", status: "PENDING", currentOfferId: "offer-1", cohortId: "source-1", plan: { termId: "term-1" } } },
  };
  const source = {
    startsAt: new Date("2026-11-02T04:00:00Z"),
    endsAt: new Date("2026-11-02T04:45:00Z"),
    status: "SCHEDULED",
    sourceInvalidated: false,
    refreshSuppressed: false,
    rescheduled: false,
    plan: { kind: "REGULAR" },
    participants: [] as {
      id: string;
      calendarSuppressed: boolean;
      tutoringPauseSuppressed: boolean;
    }[],
  };
  const refreshSchedules: { sourceTermId: string; state: string; executeAt: Date; version: number; updatedAt: Date }[] = [];
  const user = {
    emailLocale: "en",
    id: "user-1", email: notice.recipientEmail, role: "STUDENT", tuteeMember: true,
    tutorId: null as string | null, tutor: null as { status: string } | null,
    tutorAccessRevoked: false, suspendedAt: null as Date | null, mergedIntoId: null,
    recoveryVoidedAt: null as Date | null,
    schoolDeparture: null as { reason: string } | null,
    // Essential delivery must ignore all of these optional settings.
    emailInfo: false, emailSecondaryRecipients: false,
    emails: [{ email: notice.recipientEmail, verifiedAt: now }],
  };
  type Update = Omit<Partial<SessionNotice>, "attempts"> & { attempts?: number | { increment: number } };
  const update = vi.fn(async ({ data }: { data: Update }) => {
    const { attempts, ...rest } = data;
    Object.assign(notice, rest);
    if (typeof attempts === "number") notice.attempts = attempts;
    else if (attempts) notice.attempts += attempts.increment;
    return { ...notice };
  });
  const database = {
    $queryRaw: vi.fn(async () => [{ id: notice.id, leaseUntil: notice.leaseUntil, attemptId: notice.attemptId }]),
    sessionNotice: {
      findUnique: vi.fn(async () => ({ ...notice })),
      update,
      updateMany: vi.fn(async ({ where, data }: { where?: { id?: string }; data?: Partial<SessionNotice> }) => {
        if (!where?.id || where.id === notice.id) {
          if (data) Object.assign(notice, data);
        }
        return { count: 1 };
      }),
      count: vi.fn(async () => 0),
    },
    sessionPlanningResponse: { findUnique: vi.fn(async () => response) },
    sessionPlanCohort: { findUnique: vi.fn(async () => source) },
    scheduledProgramRefresh: { findMany: vi.fn(async () => refreshSchedules) },
    programCalendarDay: { count: vi.fn(async () => 0) },
    sessionResponseExecution: { findUnique: vi.fn(async ({ where }: { where: { responseId: string } }) => responseExecutions.get(where.responseId) ?? null) },
    participantConsolidation: { findUnique: vi.fn(async ({ where }: { where: { kind_sourceId: { kind: string; sourceId: string } } }) => participantExecutions.get(`${where.kind_sourceId.kind}:${where.kind_sourceId.sourceId}`) ?? null) },
    user: { findUnique: vi.fn(async () => user) },
    tutee: { findUnique: vi.fn(async () => ({ status: "ACTIVE" })) },
    auditLog: { create: vi.fn(async () => ({})) },
  };
  return { notice, response, source, refreshSchedules, user, update, responseExecutions, participantExecutions, raw: database, database: database as unknown as DomainDb };
}

it.each(["en", "zh"] as const)("composes queued essential notices using the current recipient %s preference without changing acceptance clocks", async (locale) => {
  const f = fixture();
  f.user.emailLocale = locale;
  await deliverSessionNotices(10, f.database);
  expect(transport.send).toHaveBeenCalledWith(expect.objectContaining({
    subject: locale === "en" ? "Reply Needed: Time Proposal" : "请回复辅导时间提议",
    presentation: expect.objectContaining({ locale, action: expect.objectContaining({ label: locale === "en" ? "Respond to proposal" : "回复时间提议" }) as unknown }) as unknown,
  }));
  expect(transport.mark).toHaveBeenCalledWith(f.database, "response-1", now, false, 24);
});

it("records SMTP acceptance before qualifying a responder, despite optional mail being off", async () => {
  const f = fixture();
  transport.send.mockImplementation(async () => {
    expect(f.notice.status).toBe("SENDING");
    expect(transport.mark).not.toHaveBeenCalled();
  });
  await deliverSessionNotices(10, f.database);
  expect(transport.send).toHaveBeenCalledWith(expect.objectContaining({
    category: "PROGRAM", messageId: "<session-notice-notice-1@shbs-notifications>",
  }));
  expect(f.notice).toMatchObject({ status: "SENT", attempts: 1, acceptedAt: now });
  expect(f.notice.context).not.toHaveProperty("requiresExplicitAcceptance");
  expect(transport.mark).toHaveBeenCalledWith(f.database, "response-1", now, false, 24);
});

it("treats a queued offer as obsolete after refresh cutoff without waiting for publication or settlement", async () => {
  const f = fixture();
  f.refreshSchedules.push({ sourceTermId: "term-1", state: "SCHEDULED", executeAt: f.source.startsAt, version: 1, updatedAt: now });
  const admitted = await admitSessionNotice(f.database, f.notice.id, f.notice.leaseUntil!, null);
  expect(admitted?.obsolete).toBe(true);
  await finishSessionNotice(f.database, f.notice.id, admitted!.row.attemptId!, now);
  expect(f.notice.acceptedAt).toEqual(now);
  expect(transport.mark).not.toHaveBeenCalled();
});

it("preserves SMTP acceptance but starts no response clock if refresh changes during provider delivery", async () => {
  const f = fixture();
  const admitted = await admitSessionNotice(f.database, f.notice.id, f.notice.leaseUntil!, null);
  expect(admitted?.obsolete).toBe(false);
  f.refreshSchedules.push({ sourceTermId: "term-1", state: "SCHEDULED", executeAt: f.source.startsAt, version: 1, updatedAt: now });
  await finishSessionNotice(f.database, f.notice.id, admitted!.row.attemptId!, now);
  expect(f.notice).toMatchObject({ status: "SENT", acceptedAt: now });
  expect(transport.mark).not.toHaveBeenCalled();
});

it("preserves ordinary stored context extensions while rendering only the safe notice copy", async () => {
  const f = fixture();
  f.notice.context = { isActionable: true, stage: "A", scope: "ONE", kind: "RESCHEDULE",
    extension: { synthetic: "UNRENDERED SYNTHETIC FIELD" } };
  const original = structuredClone(f.notice.context);
  await deliverSessionNotices(10, f.database);
  expect(f.notice.context).toEqual({ ...original, responseWindowHours: 24 });
  expect(f.notice.context).not.toHaveProperty("requiresExplicitAcceptance");
  const sent: unknown = transport.send.mock.calls[0]?.[0];
  expect(typeof sent === "object" && sent !== null && "text" in sent ? sent.text : null).not.toContain("UNRENDERED SYNTHETIC FIELD");
});

it("rechecks a pause activated after a notice was queued before composing essential mail", async () => {
  const f = fixture();
  f.raw.programCalendarDay.count.mockResolvedValue(1);
  await deliverSessionNotices(10, f.database);
  expect(transport.send).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining("no response will not accept it") as unknown,
  }));
  const sent: unknown = transport.send.mock.calls[0]?.[0];
  expect(typeof sent === "object" && sent !== null && "text" in sent ? sent.text : null).not.toContain("Silence can mean acceptance");
  expect(f.notice.context).toMatchObject({ requiresExplicitAcceptance: true });
});

it("retains explicit-only SMTP admission guidance when the pause is removed before provider completion", async () => {
  const f = fixture();
  f.raw.programCalendarDay.count.mockResolvedValue(1);
  const admitted = await admitSessionNotice(f.database, f.notice.id, f.notice.leaseUntil!, null);
  expect(admitted?.row.context).toMatchObject({ requiresExplicitAcceptance: true });
  f.raw.programCalendarDay.count.mockResolvedValue(0);
  await finishSessionNotice(f.database, f.notice.id, admitted!.row.attemptId!, now);
  expect(transport.mark).toHaveBeenCalledWith(f.database, f.response.id, now, true, 24);
  await finishSessionNotice(f.database, f.notice.id, admitted!.row.attemptId!, now);
  expect(transport.mark).toHaveBeenCalledTimes(1);
});

it("keeps earlier explicit-only guidance across a failed provider attempt and a retry after pause removal", async () => {
  const f = fixture();
  f.raw.programCalendarDay.count.mockResolvedValue(1);
  const first = await admitSessionNotice(f.database, f.notice.id, f.notice.leaseUntil!, null);
  await finishSessionNotice(f.database, f.notice.id, first!.row.attemptId!, null);
  f.raw.programCalendarDay.count.mockResolvedValue(0);
  f.notice.leaseUntil = new Date(now.getTime() + 300_000);
  const retry = await admitSessionNotice(f.database, f.notice.id, f.notice.leaseUntil, f.notice.attemptId);
  expect(retry?.row.context).toMatchObject({ requiresExplicitAcceptance: true });
  await finishSessionNotice(f.database, f.notice.id, retry!.row.attemptId!, now);
  expect(transport.mark).toHaveBeenCalledWith(f.database, f.response.id, now, true, 24);
});

it("keeps another already-admitted receipt's explicit-only guidance when composing the same offer", async () => {
  const f = fixture();
  f.raw.sessionNotice.count.mockResolvedValue(1);
  const admitted = await admitSessionNotice(f.database, f.notice.id, f.notice.leaseUntil!, null);
  expect(admitted?.row.context).toMatchObject({ requiresExplicitAcceptance: true });
  await finishSessionNotice(f.database, f.notice.id, admitted!.row.attemptId!, now);
  expect(transport.mark).toHaveBeenCalledWith(f.database, f.response.id, now, true, 24);
});

it("queued, unconfigured and failed mail cannot start a response clock", async () => {
  const f = fixture();
  f.notice.leaseUntil = null;
  transport.configured.mockReturnValue(false);
  const deferredCount = await deliverSessionNotices(10, f.database);
  expect(deferredCount).toBe(0);
  expect(f.notice).toMatchObject({ status: "PENDING", attempts: 0, acceptedAt: null, leaseUntil: null });
  expect(f.notice.lastError).toContain("unavailable");
  expect(f.notice.availableAt.getTime()).toBe(now.getTime() + 60_000);
  // Short-circuit must skip both FOR UPDATE SKIP LOCKED claim and global planning advisory locks (#1007).
  expect(f.raw.$queryRaw).not.toHaveBeenCalled();
  expect(transport.lock).not.toHaveBeenCalled();
  expect(transport.send).not.toHaveBeenCalled();
  expect(transport.mark).not.toHaveBeenCalled();
  transport.configured.mockReturnValue(true);
  f.notice.leaseUntil = new Date(now.getTime() + 300_000);
  transport.send.mockRejectedValue(new Error("PRIVATE SMTP credential sentinel"));
  await deliverSessionNotices(10, f.database);
  expect(f.notice).toMatchObject({ status: "PENDING", attempts: 1, acceptedAt: null });
  expect(f.notice.lastError).not.toContain("PRIVATE");
  expect(transport.mark).not.toHaveBeenCalled();
});

it("fences stale leases and attempt completions from a newer delivery attempt", async () => {
  const f = fixture();
  expect(await admitSessionNotice(f.database, f.notice.id, new Date(now.getTime() + 1), null)).toBeNull();
  expect(await admitSessionNotice(f.database, f.notice.id, f.notice.leaseUntil!, "old-attempt")).toBeNull();
  const admitted = await admitSessionNotice(f.database, f.notice.id, f.notice.leaseUntil!, null);
  expect(admitted?.row.attemptId).toBeTruthy();
  await finishSessionNotice(f.database, f.notice.id, "old-attempt", now);
  expect(f.notice.status).toBe("SENDING");
  expect(transport.mark).not.toHaveBeenCalled();
});

it("keeps superseded transition email historical and never qualifies an obsolete offer", async () => {
  const f = fixture();
  f.response.offer.request.currentOfferId = "new-offer";
  await deliverSessionNotices(10, f.database);
  expect(transport.send).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("this offer is no longer open") as unknown }));
  expect(f.notice.status).toBe("SENT");
  expect(transport.mark).not.toHaveBeenCalled();
});

it("treats a passed short-notice cutoff as historical even if a deadline sweep was unavailable", async () => {
  const f = fixture();
  f.response.offer.cutoffAt = now;
  await deliverSessionNotices(10, f.database);
  expect(transport.send).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("this offer is no longer open") as unknown }));
  expect(transport.mark).not.toHaveBeenCalled();
});

it("qualifies the tutor's B response only through that tutor's delivery receipt", async () => {
  const f = fixture();
  f.response.actorKey = "tutor:tutor-1";
  f.user.tutorId = "tutor-1";
  f.user.tutor = { status: "ACTIVE" };
  f.user.role = "TUTOR";
  f.notice.context = { isActionable: true, stage: "B" };
  await deliverSessionNotices(10, f.database);
  expect(transport.mark).toHaveBeenCalledWith(f.database, "response-1", now, false, 24);
  expect(transport.send).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("%2Fschedule%23sessions") as unknown }));
  expect(transport.owned).not.toHaveBeenCalled();
});

it("preserves acceptance evidence when a response changes while SMTP is in flight", async () => {
  const f = fixture();
  transport.send.mockImplementation(async () => { f.response.state = "ACCEPTED"; });
  await deliverSessionNotices(10, f.database);
  expect(f.notice).toMatchObject({ status: "SENT", acceptedAt: now });
  expect(transport.mark).not.toHaveBeenCalled();
});

it("never qualifies a cancelled proposal, before admission or during an admitted send", async () => {
  const before = fixture();
  before.response.offer.request.status = "CANCELLED";
  await deliverSessionNotices(10, before.database);
  expect(transport.send).toHaveBeenCalledWith(expect.objectContaining({
    subject: expect.stringContaining("Outdated Session Notice") as unknown,
    text: expect.stringContaining("this offer is no longer open") as unknown,
    presentation: expect.objectContaining({
      action: expect.objectContaining({ label: "View current schedule" }) as unknown,
    }) as unknown,
  }));
  expect(transport.mark).not.toHaveBeenCalled();
  transport.send.mockClear();
  const during = fixture();
  transport.send.mockImplementation(async () => { during.response.offer.request.status = "CANCELLED"; });
  await deliverSessionNotices(10, during.database);
  expect(during.notice).toMatchObject({ status: "SENT", acceptedAt: now });
  expect(transport.mark).not.toHaveBeenCalled();
});

it("blocks removed address ownership and revoked respondent access", async () => {
  const f = fixture();
  f.user.emails = [];
  await deliverSessionNotices(10, f.database);
  expect(f.notice.status).toBe("BLOCKED");
  expect(transport.send).not.toHaveBeenCalled();
  const other = fixture();
  transport.owned.mockResolvedValue([]);
  await deliverSessionNotices(10, other.database);
  expect(other.notice.status).toBe("BLOCKED");
  expect(transport.mark).not.toHaveBeenCalled();
});

it("blocks dual-role tutee delivery and response qualification until tutee-policy is accepted", async () => {
  const blocked = fixture();
  blocked.user.role = "TUTOR";
  blocked.user.tutorId = "tutor-other";
  blocked.user.tuteeMember = true;
  transport.findAccountPolicy.mockResolvedValueOnce(null);

  await deliverSessionNotices(10, blocked.database);
  expect(transport.findAccountPolicy).toHaveBeenCalledWith(
    blocked.database,
    blocked.user.id,
    "tutee-policy",
  );
  expect(blocked.notice.status).toBe("BLOCKED");
  expect(transport.send).not.toHaveBeenCalled();
  expect(transport.mark).not.toHaveBeenCalled();

  // If tutee-policy acceptance is present at admission but absent at finish, acceptance is preserved without starting the clock.
  const midFlight = fixture();
  midFlight.user.role = "TUTOR";
  midFlight.user.tutorId = "tutor-other";
  midFlight.user.tuteeMember = true;
  transport.findAccountPolicy
    .mockResolvedValueOnce({ id: "pa-1" })
    .mockResolvedValueOnce(null);
  await deliverSessionNotices(10, midFlight.database);
  expect(midFlight.notice).toMatchObject({ status: "SENT", acceptedAt: now });
  expect(transport.mark).not.toHaveBeenCalled();

  // With accepted tutee-policy, dual-role tutee delivery succeeds and qualifies the response.
  const allowed = fixture();
  allowed.user.role = "TUTOR";
  allowed.user.tutorId = "tutor-other";
  allowed.user.tuteeMember = true;
  transport.findAccountPolicy.mockResolvedValue({ id: "pa-1" });
  await deliverSessionNotices(10, allowed.database);
  expect(allowed.notice).toMatchObject({ status: "SENT", acceptedAt: now });
  expect(transport.mark).toHaveBeenCalledWith(
    allowed.database,
    allowed.response.id,
    now,
    false,
    24,
  );
});

it("bounds retry exhaustion and uses priority order in a bounded claim", async () => {
  const f = fixture();
  f.notice.attempts = 4;
  transport.send.mockRejectedValue(new Error("transport unavailable"));
  await deliverSessionNotices(999, f.database);
  expect(f.notice).toMatchObject({ status: "FAILED", attempts: 5 });
  expect(f.raw.$queryRaw.mock.calls[0]).toContain(50);
  expect(String(f.raw.$queryRaw.mock.calls[0])).toContain("ORDER BY priority DESC");
  expect(transport.mark).not.toHaveBeenCalled();
});

it("retries a failed receipt once without replaying a schedule or resetting accepted evidence", async () => {
  const f = fixture();
  f.notice.status = "FAILED";
  f.notice.leaseUntil = null;
  f.notice.attempts = 5;
  f.notice.lastError = "previous failure";
  expect(await retrySessionNotice(f.database, f.notice.id, f.user.id)).toEqual({ queued: true, status: "PENDING" });
  expect(f.notice).toMatchObject({ id: "notice-1", attempts: 0, acceptedAt: null, responseId: "response-1" });
  expect(await retrySessionNotice(f.database, f.notice.id, f.user.id)).toEqual({ queued: false, status: "PENDING" });
  f.notice.status = "SENT";
  f.notice.acceptedAt = now;
  expect(await retrySessionNotice(f.database, f.notice.id, f.user.id)).toEqual({ queued: false, status: "SENT" });
  expect(f.notice.acceptedAt).toEqual(now);
  expect(transport.mark).not.toHaveBeenCalled();
  expect(transport.send).not.toHaveBeenCalled();
});

it.each([false, true])("preserves actual explicit admission across manual retry without inventing it for a queued notice (attempted: %s)", async (attempted) => {
  const f = fixture();
  f.notice.context = { isActionable: true, requiresExplicitAcceptance: true };
  let oldAttempt: string | null = null;
  if (attempted) {
    f.raw.programCalendarDay.count.mockResolvedValue(1);
    const first = await admitSessionNotice(f.database, f.notice.id, f.notice.leaseUntil!, null);
    oldAttempt = first!.row.attemptId!;
    await finishSessionNotice(f.database, f.notice.id, oldAttempt, null);
  } else {
    // Queued guidance was never admitted to SMTP; it may use the live normal
    // policy after removal, unlike a failed or lost-acknowledgement attempt.
    f.notice.status = "BLOCKED";
    f.notice.leaseUntil = null;
    f.notice.lastError = "transport unavailable before admission";
  }
  f.raw.programCalendarDay.count.mockResolvedValue(0);
  const priorAdmission = f.notice.attemptStartedAt;
  expect(await retrySessionNotice(f.database, f.notice.id, f.user.id)).toEqual({ queued: true, status: "PENDING" });
  expect(f.notice).toMatchObject({ attemptId: null, leaseUntil: null, attemptStartedAt: priorAdmission });
  expect(await retrySessionNotice(f.database, f.notice.id, f.user.id)).toEqual({ queued: false, status: "PENDING" });
  f.notice.leaseUntil = new Date(now.getTime() + 300_000);
  const retry = await admitSessionNotice(f.database, f.notice.id, f.notice.leaseUntil, null);
  if (attempted) expect(retry?.row.context).toMatchObject({ requiresExplicitAcceptance: true });
  else expect(retry?.row.context).not.toHaveProperty("requiresExplicitAcceptance");
  if (oldAttempt) {
    await finishSessionNotice(f.database, f.notice.id, oldAttempt, now);
    expect(f.notice).toMatchObject({ status: "SENDING", attemptId: retry!.row.attemptId });
    expect(transport.mark).not.toHaveBeenCalled();
  }
  await finishSessionNotice(f.database, f.notice.id, retry!.row.attemptId!, now);
  expect(transport.mark).toHaveBeenCalledWith(f.database, f.response.id, now, attempted, 24);
});

it("retains visible retry blockers and prevents another participant from retrying", async () => {
  const f = fixture();
  f.notice.status = "BLOCKED";
  f.notice.leaseUntil = null;
  f.user.emails = [];
  expect(await retrySessionNotice(f.database, f.notice.id, f.user.id)).toEqual({ queued: false, status: "BLOCKED" });
  f.user.emails = [{ email: f.user.email, verifiedAt: now }];
  transport.configured.mockReturnValue(false);
  expect(await retrySessionNotice(f.database, f.notice.id, f.user.id)).toEqual({ queued: false, status: "BLOCKED" });
  expect(f.notice.lastError).toContain("unavailable");
  f.raw.user.findUnique.mockResolvedValue({ ...f.user, id: "other-participant" });
  await expect(retrySessionNotice(f.database, f.notice.id, "other-participant")).rejects.toMatchObject({ code: "FORBIDDEN" });
});


it("uses reviewed response execution for delivery while retaining the original actor evidence", async () => {
  const f = fixture();
  f.response.actorUserId = "original-user";
  f.response.actorKey = "tutee:original-profile";
  const original = structuredClone(f.response);
  f.participantExecutions.set("TUTEE:original-profile", { kind: "TUTEE", sourceId: "original-profile", targetId: "tutee-1", active: true, revision: 1, receiptId: "reviewed-transfer", effectiveAt: now });
  f.responseExecutions.set(f.response.id, { responseId: f.response.id, userId: f.user.id, profileKind: "TUTEE", profileId: "tutee-1", respondedByUserId: null, revision: 1, receiptId: "reviewed-transfer" });
  await deliverSessionNotices(10, f.database);
  expect(f.notice).toMatchObject({ status: "SENT", acceptedAt: now });
  expect(f.raw.tutee.findUnique).toHaveBeenCalledWith({ where: { id: "tutee-1" }, select: { status: true } });
  expect(transport.mark).toHaveBeenCalledWith(f.database, f.response.id, now, false, 24);
  expect(f.response).toEqual(original);
});

it("does not qualify an old recipient after response execution moves during SMTP", async () => {
  const f = fixture();
  transport.send.mockImplementation(async () => {
    f.responseExecutions.set(f.response.id, { responseId: f.response.id, userId: "new-reader", profileKind: "TUTEE", profileId: "new-profile", respondedByUserId: null, revision: 1, receiptId: "concurrent-transfer" });
  });
  await deliverSessionNotices(10, f.database);
  expect(f.notice).toMatchObject({ status: "SENT", acceptedAt: now });
  expect(f.response).toMatchObject({ actorUserId: "user-1", actorKey: "tutee:tutee-1" });
  expect(transport.mark).not.toHaveBeenCalled();
});

it("isolates per-row admission failures and releases leases for unprocessed rows in finally", async () => {
  const f = fixture();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const firstLease = f.notice.leaseUntil;
  const secondLease = new Date(now.getTime() + 300_000);
  f.raw.$queryRaw
    .mockResolvedValueOnce([
      { id: "broken-notice", leaseUntil: firstLease, attemptId: null },
      { id: f.notice.id, leaseUntil: secondLease, attemptId: null },
    ])
    .mockResolvedValue([]);
  f.notice.leaseUntil = secondLease;
  f.raw.sessionNotice.findUnique
    .mockRejectedValueOnce(new Error("transient admission error"))
    .mockImplementation(async () => ({ ...f.notice }));
  try {
    await deliverSessionNotices(10, f.database);
  } finally {
    errorSpy.mockRestore();
  }
  expect(transport.send).toHaveBeenCalledTimes(1);
  expect(f.notice).toMatchObject({ status: "SENT", acceptedAt: now });
  expect(f.raw.sessionNotice.updateMany).toHaveBeenCalledWith({
    where: { id: "broken-notice", leaseUntil: firstLease, attemptId: null },
    data: { leaseUntil: null },
  });
});

it("enforces rate limit, departure/voided checks, and actionability on retrySessionNotice", async () => {
  const f = fixture();
  f.notice.status = "FAILED";
  f.notice.leaseUntil = null;
  f.notice.attempts = 5;

  // Non-actionable (obsolete) actionable notice is not requeued.
  f.response.offer.request.status = "CANCELLED";
  expect(await retrySessionNotice(f.database, f.notice.id, f.user.id)).toEqual({
    queued: false,
    status: "FAILED",
  });
  expect(f.raw.auditLog.create).not.toHaveBeenCalled();

  // Restore actionable state, then verify departed/voided actor is blocked.
  f.response.offer.request.status = "PENDING";
  f.raw.user.findUnique.mockResolvedValueOnce({
    ...f.user,
    schoolDeparture: { reason: "GRADUATED" },
  });
  await expect(retrySessionNotice(f.database, f.notice.id, f.user.id)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  f.raw.user.findUnique.mockResolvedValueOnce({
    ...f.user,
    recoveryVoidedAt: now,
  });
  await expect(retrySessionNotice(f.database, f.notice.id, f.user.id)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });

  // Exhaust per-actor/notice rate limit (5 calls per window; 3 already used above).
  await retrySessionNotice(f.database, f.notice.id, f.user.id);
  await retrySessionNotice(f.database, f.notice.id, f.user.id);
  await expect(retrySessionNotice(f.database, f.notice.id, f.user.id)).rejects.toMatchObject({
    code: "TOO_MANY_REQUESTS",
  });
});

it("stops mid-batch during worker shutdown and releases unprocessed leases", async () => {
  const f = fixture();
  const secondLease = new Date(now.getTime() + 300_000);
  f.raw.$queryRaw
    .mockResolvedValueOnce([
      { id: f.notice.id, leaseUntil: f.notice.leaseUntil, attemptId: null },
      { id: "notice-2", leaseUntil: secondLease, attemptId: null },
    ])
    .mockResolvedValue([]);
  transport.send.mockImplementationOnce(async () => {
    await stopSessionPlanningWorker();
  });
  try {
    await deliverSessionNotices(10, f.database);
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(f.raw.sessionNotice.updateMany).toHaveBeenCalledWith({
      where: { id: "notice-2", leaseUntil: secondLease, attemptId: null },
      data: { leaseUntil: null },
    });
  } finally {
    (
      globalThis as typeof globalThis & { sessionPlanningShutdown?: boolean }
    ).sessionPlanningShutdown = false;
  }
});

it("rejects VIEWER self-retry with FORBIDDEN and blocks admin retry when recipient owner is VIEWER", async () => {
  const f = fixture();
  f.notice.status = "FAILED";
  f.notice.leaseUntil = null;
  f.notice.attempts = 5;

  // VIEWER recipient cannot self-retry.
  f.raw.user.findUnique.mockResolvedValueOnce({ ...f.user, role: "VIEWER" });
  await expect(
    retrySessionNotice(f.database, f.notice.id, f.user.id),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(f.raw.auditLog.create).not.toHaveBeenCalled();

  // Admin retrying a notice for a VIEWER owner marks the notice BLOCKED instead of requeuing.
  f.raw.user.findUnique
    .mockResolvedValueOnce({ ...f.user, id: "admin-1", role: "ADMIN" })
    .mockResolvedValueOnce({ ...f.user, role: "VIEWER" });
  expect(
    await retrySessionNotice(f.database, f.notice.id, "admin-1"),
  ).toEqual({ queued: false, status: "BLOCKED" });
  expect(f.notice.status).toBe("BLOCKED");
  expect(f.raw.auditLog.create).not.toHaveBeenCalled();
});

describe("session planning worker lifecycle", () => {
  it("starts idempotently with a single unref'd 30s interval", async () => {
    const realSetInterval = globalThis.setInterval;
    const unrefSpy = vi.fn();
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((fn: () => void, delay?: number) => {
        const handle = realSetInterval(fn, delay);
        const realUnref = handle.unref.bind(handle);
        handle.unref = () => {
          unrefSpy();
          return realUnref();
        };
        return handle;
      }) as typeof setInterval);

    startSessionPlanningWorker();
    startSessionPlanningWorker();
    await vi.advanceTimersByTimeAsync(0);

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
    expect(unrefSpy).toHaveBeenCalledTimes(1);
    expect(transport.ensure).toHaveBeenCalledTimes(1);
    expect(transport.sweep).toHaveBeenCalledTimes(1);
    expect(transport.queryRaw).toHaveBeenCalledTimes(1);
  });

  it("prevents overlapping ticks while a tick is running and executes phases in order", async () => {
    const order: string[] = [];
    let releaseEnsure: (() => void) | undefined;

    transport.ensure.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          order.push("ensure");
          releaseEnsure = resolve;
        }),
    );
    transport.sweep.mockImplementation(async () => {
      order.push("sweep");
    });
    transport.queryRaw.mockImplementation(async () => {
      order.push("deliver");
      return [];
    });

    try {
      startSessionPlanningWorker();
      expect(transport.ensure).toHaveBeenCalledTimes(1);
      expect(transport.sweep).not.toHaveBeenCalled();

      // Multiple 30s intervals pass while the first tick is still in flight.
      await vi.advanceTimersByTimeAsync(90_000);
      expect(transport.ensure).toHaveBeenCalledTimes(1);
      expect(transport.sweep).not.toHaveBeenCalled();
      expect(transport.queryRaw).not.toHaveBeenCalled();

      releaseEnsure?.();
      releaseEnsure = undefined;
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toEqual(["ensure", "sweep", "deliver"]);

      // Once released, the next 30s tick proceeds normally (skipping ensure within 15m window).
      await vi.advanceTimersByTimeAsync(30_000);
      expect(transport.ensure).toHaveBeenCalledTimes(1);
      expect(transport.sweep).toHaveBeenCalledTimes(2);
      expect(transport.queryRaw).toHaveBeenCalledTimes(2);
    } finally {
      releaseEnsure?.();
    }
  });

  it("uses 15-minute success and 60-second failure cadence for ensureSessionPlanningWindow", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    startSessionPlanningWorker();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.ensure).toHaveBeenCalledTimes(1);

    // 14m30s later: sweep and delivery run every 30s, but preparation stays gated until 15m.
    await vi.advanceTimersByTimeAsync(14 * 60_000 + 30_000);
    expect(transport.ensure).toHaveBeenCalledTimes(1);
    expect(transport.sweep).toHaveBeenCalledTimes(30);

    // At 15m00s: preparation runs again; fail this attempt to trigger the 60s retry cadence.
    transport.ensure.mockRejectedValueOnce(
      Object.assign(new Error("transient db failure"), { code: "P2024" }),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect(transport.ensure).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenCalledWith(
      "[session-planning] Publication catch-up failed; inspect database and source plans.",
      { name: "Error", code: "P2024" },
    );

    // 30s after failure: still waiting for the 60s backoff window.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(transport.ensure).toHaveBeenCalledTimes(2);

    // 60s after failure: retries and succeeds, restoring the 15-minute cadence.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(transport.ensure).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.ensure).toHaveBeenCalledTimes(3);
  });

  it("contains per-phase failures across ensure, sweep, and delivery with safeErrorMeta logging", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    transport.ensure.mockRejectedValueOnce(
      Object.assign(new Error("SENSITIVE_ENSURE_SECRET"), { code: "P2024" }),
    );
    transport.sweep.mockRejectedValueOnce(
      Object.assign(new Error("SENSITIVE_SWEEP_SECRET"), { code: "P2028" }),
    );
    transport.queryRaw.mockRejectedValueOnce(
      Object.assign(new Error("SENSITIVE_DELIVERY_SECRET"), { code: "ECONNRESET" }),
    );

    startSessionPlanningWorker();
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.ensure).toHaveBeenCalledTimes(1);
    expect(transport.sweep).toHaveBeenCalledTimes(1);
    expect(transport.queryRaw).toHaveBeenCalledTimes(1);

    expect(errorSpy).toHaveBeenCalledWith(
      "[session-planning] Publication catch-up failed; inspect database and source plans.",
      { name: "Error", code: "P2024" },
    );
    expect(errorSpy).toHaveBeenCalledWith(
      "[session-planning] Deadline sweep failed; inspect database and request state.",
      { name: "Error", code: "P2028" },
    );
    expect(errorSpy).toHaveBeenCalledWith(
      "[session-planning] Delivery sweep failed; inspect session delivery and database status.",
      { name: "Error", code: "ECONNRESET" },
    );
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain("SENSITIVE_ENSURE_SECRET");
    expect(logged).not.toContain("SENSITIVE_SWEEP_SECRET");
    expect(logged).not.toContain("SENSITIVE_DELIVERY_SECRET");

    // Subsequent tick recovers cleanly without stale error state.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(transport.sweep).toHaveBeenCalledTimes(2);
    expect(transport.queryRaw).toHaveBeenCalledTimes(2);
  });

  it("short-circuits remaining phases when stopSessionPlanningWorker is called mid-tick", async () => {
    // 1) Stop during ensureSessionPlanningWindow -> skips sweep and deliver.
    let releaseEnsure: (() => void) | undefined;
    transport.ensure.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseEnsure = resolve;
        }),
    );

    let stoppingAfterEnsure: Promise<void> | undefined;
    try {
      startSessionPlanningWorker();
      expect(transport.ensure).toHaveBeenCalledTimes(1);
      stoppingAfterEnsure = stopSessionPlanningWorker();
      releaseEnsure?.();
      releaseEnsure = undefined;
      await stoppingAfterEnsure;
    } finally {
      releaseEnsure?.();
      await Promise.allSettled(
        stoppingAfterEnsure ? [stoppingAfterEnsure] : [],
      );
    }

    expect(transport.sweep).not.toHaveBeenCalled();
    expect(transport.queryRaw).not.toHaveBeenCalled();

    // 2) Stop during sweepSessionPlanning -> skips deliver.
    let releaseSweep: (() => void) | undefined;
    transport.ensure.mockResolvedValueOnce(undefined);
    transport.sweep.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSweep = resolve;
        }),
    );

    let stoppingAfterSweep: Promise<void> | undefined;
    try {
      startSessionPlanningWorker();
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.ensure).toHaveBeenCalledTimes(2);
      expect(transport.sweep).toHaveBeenCalledTimes(1);

      stoppingAfterSweep = stopSessionPlanningWorker();
      releaseSweep?.();
      releaseSweep = undefined;
      await stoppingAfterSweep;
    } finally {
      releaseSweep?.();
      await Promise.allSettled(stoppingAfterSweep ? [stoppingAfterSweep] : []);
    }

    expect(transport.queryRaw).not.toHaveBeenCalled();
  });

  it("drains an active tick on stopSessionPlanningWorker and prevents future ticks", async () => {
    // Idle stop resolves immediately.
    await expect(stopSessionPlanningWorker()).resolves.toBeUndefined();

    let finishEnsure: (() => void) | undefined;
    transport.ensure.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishEnsure = resolve;
        }),
    );

    let stopping: Promise<void> | undefined;
    try {
      startSessionPlanningWorker();
      expect(transport.ensure).toHaveBeenCalledTimes(1);

      let drained = false;
      stopping = stopSessionPlanningWorker().then(() => {
        drained = true;
      });

      await Promise.resolve();
      expect(drained).toBe(false);

      finishEnsure?.();
      finishEnsure = undefined;
      await stopping;
      expect(drained).toBe(true);
      expect(transport.sweep).not.toHaveBeenCalled();
      expect(transport.queryRaw).not.toHaveBeenCalled();

      // No future ticks fire after stopping.
      await vi.advanceTimersByTimeAsync(180_000);
      expect(transport.ensure).toHaveBeenCalledTimes(1);
      expect(transport.sweep).not.toHaveBeenCalled();
      expect(transport.queryRaw).not.toHaveBeenCalled();
    } finally {
      finishEnsure?.();
      await Promise.allSettled(stopping ? [stopping] : []);
    }
  });

  it("anchors recurring cadence to staggered startup so deadlines inside the first window are not skipped", async () => {
    setPgListenerConnectedForTest(true);
    (db.sessionNotice as unknown as { findFirst?: unknown }).findFirst = vi.fn();
    const dueInsideFirstCadence = new Date(now.getTime() + 20_000);
    transport.queryRaw
      .mockResolvedValueOnce([
        {
          sweepNeeded: false,
          noticesDue: false,
          nextWakeAt: dueInsideFirstCadence,
        },
      ])
      .mockResolvedValue([
        { sweepNeeded: false, noticesDue: false, nextWakeAt: null },
      ]);

    // 1. Staggered start is idempotent and anchors 30s cadence to t=500ms.
    startSessionPlanningWorker({ initialDelayMs: 500 });
    startSessionPlanningWorker({ initialDelayMs: 500 });
    expect(transport.queryRaw).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(499);
    expect(transport.queryRaw).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(transport.queryRaw).toHaveBeenCalledTimes(1);

    // Next tick fires at t=30_500ms (500 + 30_000), NOT skipped until t=60_000ms.
    await vi.advanceTimersByTimeAsync(29_999);
    expect(transport.queryRaw).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.queryRaw).toHaveBeenCalledTimes(2);
    await stopSessionPlanningWorker();
    expect(vi.getTimerCount()).toBe(0);

    // 2. Early immediate wake cancels initialTimer without double-firing.
    transport.queryRaw.mockClear();
    startSessionPlanningWorker({ initialDelayMs: 500 });
    await vi.advanceTimersByTimeAsync(100);
    expect(transport.queryRaw).not.toHaveBeenCalled();
    wakeSessionPlanningWorker({ immediate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.queryRaw).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(transport.queryRaw).toHaveBeenCalledTimes(1);
    await stopSessionPlanningWorker();
    expect(vi.getTimerCount()).toBe(0);

    // 3. Stopping before initialDelayMs fires leaves zero timers.
    transport.queryRaw.mockClear();
    startSessionPlanningWorker({ initialDelayMs: 500 });
    await stopSessionPlanningWorker();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(transport.queryRaw).not.toHaveBeenCalled();
  });
});

describe("session notice destination routing (#1029)", () => {
  it("resolves recipient role with precedence responseActorKey > context.recipientRole > dedupeKey suffix", () => {
    // responseActorKey wins over context and dedupeKey
    expect(
      resolveSessionNoticeRecipientRole({
        responseActorKey: "tutee:s1",
        context: { recipientRole: "tutor" },
        dedupeKey: "req-1:1:proposed:tutor:t1",
      }),
    ).toBe("tutee");
    expect(
      resolveSessionNoticeRecipientRole({
        responseActorKey: "tutor:t1",
        context: { recipientRole: "tutee" },
        dedupeKey: "req-1:1:proposed:tutee:s1",
      }),
    ).toBe("tutor");

    // context.recipientRole wins over dedupeKey when responseActorKey is absent
    expect(
      resolveSessionNoticeRecipientRole({
        responseActorKey: null,
        context: { recipientRole: "tutee" },
        dedupeKey: "cohort:c1:1:cancelled:tutor:t1",
      }),
    ).toBe("tutee");

    // Invalid context.recipientRole falls through to dedupeKey across all 3 legacy formats
    expect(
      resolveSessionNoticeRecipientRole({
        responseActorKey: null,
        context: { recipientRole: "admin" },
        dedupeKey: "cohort:c1:2:schedule_updated:tutee:s1",
      }),
    ).toBe("tutee");
    expect(
      resolveSessionNoticeRecipientRole({
        responseActorKey: null,
        context: {},
        dedupeKey: "req-9:3:accepted:tutor:t9",
      }),
    ).toBe("tutor");
    expect(
      resolveSessionNoticeRecipientRole({
        responseActorKey: null,
        context: {},
        dedupeKey: "suggestion:sug-1:tutee:s2",
      }),
    ).toBe("tutee");

    // Trailing anchor prevents earlier `:tutor:` segments from false-matching
    expect(
      resolveSessionNoticeRecipientRole({
        responseActorKey: null,
        context: {},
        dedupeKey: "cohort:tutor:1:cancelled:tutee:tutor",
      }),
    ).toBe("tutee");

    // Unknown falls back to null -> student portal (never tutor portal)
    expect(
      resolveSessionNoticeRecipientRole({
        responseActorKey: null,
        context: {},
        dedupeKey: "legacy-manual-key",
      }),
    ).toBeNull();
    expect(
      resolveSessionNoticeDestination({
        responseActorKey: null,
        context: {},
        dedupeKey: "legacy-manual-key",
      }),
    ).toBe("/student?view=schedule#sessions");
  });

  it("routes non-response tutee notices to /student?view=schedule#sessions for dual-role and former tutors", async () => {
    // 1. Active dual-role tutor+tutee receiving non-response tutee notice with explicit recipientRole
    const dualExplicit = fixture();
    dualExplicit.notice.responseId = null;
    dualExplicit.notice.event = "schedule_updated";
    dualExplicit.notice.dedupeKey = "cohort:c1:2:schedule_updated:tutee:tutee-1";
    dualExplicit.notice.context = {
      isActionable: false,
      recipientRole: "tutee",
      startsAt: "2026-11-02T04:00:00.000Z",
      endsAt: "2026-11-02T04:45:00.000Z",
      timeZone: "Asia/Shanghai",
    };
    dualExplicit.user.role = "TUTOR";
    dualExplicit.user.tutorId = "tutor-1";
    dualExplicit.user.tutor = { status: "ACTIVE" };
    const admittedExplicit = await admitSessionNotice(
      dualExplicit.database,
      dualExplicit.notice.id,
      dualExplicit.notice.leaseUntil!,
      null,
    );
    expect(admittedExplicit?.destination).toBe("/student?view=schedule#sessions");

    // 2. Active dual-role tutor+tutee receiving legacy queued tutee notice (no recipientRole in context)
    const dualLegacy = fixture();
    dualLegacy.notice.responseId = null;
    dualLegacy.notice.event = "accepted";
    dualLegacy.notice.dedupeKey = "req-1:2:accepted:tutee:tutee-1";
    dualLegacy.notice.context = {
      isActionable: false,
      startsAt: "2026-11-02T04:00:00.000Z",
      endsAt: "2026-11-02T04:45:00.000Z",
      timeZone: "Asia/Shanghai",
    };
    dualLegacy.user.role = "TUTOR";
    dualLegacy.user.tutorId = "tutor-1";
    dualLegacy.user.tutor = { status: "ACTIVE" };
    const admittedLegacy = await admitSessionNotice(
      dualLegacy.database,
      dualLegacy.notice.id,
      dualLegacy.notice.leaseUntil!,
      null,
    );
    expect(admittedLegacy?.destination).toBe("/student?view=schedule#sessions");

    // 3. Revoked/inactive former tutor participating as a tutee receiving non-response notice
    const formerTutor = fixture();
    formerTutor.notice.responseId = null;
    formerTutor.notice.event = "cancelled";
    formerTutor.notice.dedupeKey = "cohort:c1:3:cancelled:tutee:tutee-1";
    formerTutor.notice.context = {
      isActionable: false,
      recipientRole: "tutee",
      startsAt: "2026-11-02T04:00:00.000Z",
      endsAt: "2026-11-02T04:45:00.000Z",
      timeZone: "Asia/Shanghai",
    };
    formerTutor.user.tutorId = "former-tutor-1";
    formerTutor.user.tutorAccessRevoked = true;
    formerTutor.user.tutor = { status: "INACTIVE" };
    const admittedFormer = await admitSessionNotice(
      formerTutor.database,
      formerTutor.notice.id,
      formerTutor.notice.leaseUntil!,
      null,
    );
    expect(admittedFormer?.destination).toBe("/student?view=schedule#sessions");

    // 4. Dual-role account receiving non-response tutor notice still routes to /schedule#sessions
    const dualTutorSide = fixture();
    dualTutorSide.notice.responseId = null;
    dualTutorSide.notice.event = "accepted";
    dualTutorSide.notice.dedupeKey = "req-1:2:accepted:tutor:tutor-1";
    dualTutorSide.notice.context = {
      isActionable: false,
      recipientRole: "tutor",
      startsAt: "2026-11-02T04:00:00.000Z",
      endsAt: "2026-11-02T04:45:00.000Z",
      timeZone: "Asia/Shanghai",
    };
    dualTutorSide.user.role = "TUTOR";
    dualTutorSide.user.tutorId = "tutor-1";
    dualTutorSide.user.tutor = { status: "ACTIVE" };
    const admittedTutor = await admitSessionNotice(
      dualTutorSide.database,
      dualTutorSide.notice.id,
      dualTutorSide.notice.leaseUntil!,
      null,
    );
    expect(admittedTutor?.destination).toBe("/schedule#sessions");

    // 5. Unknown role with user.tutorId set never misroutes to /schedule#sessions
    const unknownRole = fixture();
    unknownRole.notice.responseId = null;
    unknownRole.notice.event = "stale";
    unknownRole.notice.dedupeKey = "legacy-opaque-key";
    unknownRole.notice.context = { isActionable: false };
    unknownRole.user.tutorId = "tutor-1";
    unknownRole.user.tutor = { status: "ACTIVE" };
    const admittedUnknown = await admitSessionNotice(
      unknownRole.database,
      unknownRole.notice.id,
      unknownRole.notice.leaseUntil!,
      null,
    );
    expect(admittedUnknown?.destination).toBe("/student?view=schedule#sessions");
  });
});

describe("session notice drain loop, wake-race arbitration, and stale-source guards (#1007, #1009)", () => {
  it("drains multi-batch bursts in one tick within time and batch budgets and stops on partial batch or shutdown (#1007)", async () => {
    let nowPerf = 1_000;
    const sendBatch = vi
      .fn<(limit: number, database: DomainDb, deadline?: number) => Promise<number>>()
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce(4);

    const total = await drainSessionNoticeQueue(
      sendBatch,
      db,
      () => nowPerf,
    );
    expect(total).toBe(24);
    expect(sendBatch).toHaveBeenCalledTimes(3);
    expect(sendBatch).toHaveBeenNthCalledWith(1, 10, db, 21_000, expect.any(Function));

    // Stops immediately when elapsed clock reaches the 20s drain budget.
    sendBatch.mockReset();
    sendBatch.mockImplementation(async () => {
      nowPerf += 12_000;
      return 10;
    });
    nowPerf = 1_000;
    const budgeted = await drainSessionNoticeQueue(
      sendBatch,
      db,
      () => nowPerf,
    );
    expect(budgeted).toBe(20);
    expect(sendBatch).toHaveBeenCalledTimes(2);

    // deliverSessionNotices respects injected deadline/clock mid-batch and releases unprocessed leases.
    const f = fixture();
    const secondLease = new Date(now.getTime() + 300_000);
    f.raw.$queryRaw.mockResolvedValueOnce([
      { id: f.notice.id, leaseUntil: f.notice.leaseUntil, attemptId: null },
      { id: "notice-deferred", leaseUntil: secondLease, attemptId: null },
    ]);
    let batchClock = 5_000;
    transport.send.mockImplementationOnce(async () => {
      batchClock = 25_001;
    });
    const delivered = await deliverSessionNotices(10, f.database, 25_000, () => batchClock);
    expect(delivered).toBe(1);
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(f.raw.sessionNotice.updateMany).toHaveBeenCalledWith({
      where: { id: "notice-deferred", leaseUntil: secondLease, attemptId: null },
      data: { leaseUntil: null },
    });
  });

  it("preserves concurrent wakeups during an in-flight idle probe and avoids forcing prep on delivery-only wakes (#1007)", async () => {
    setPgListenerConnectedForTest(true);
    (db.sessionNotice as unknown as { findFirst?: unknown }).findFirst = vi.fn();

    let releaseProbe: (() => void) | undefined;
    let probeCalls = 0;
    transport.queryRaw.mockImplementation(() => {
      probeCalls += 1;
      if (probeCalls === 1) {
        return new Promise((resolve) => {
          releaseProbe = () =>
            resolve([{ sweepNeeded: false, noticesDue: false, nextWakeAt: null }]);
        });
      }
      if (probeCalls === 2) {
        return Promise.resolve([{ sweepNeeded: false, noticesDue: true, nextWakeAt: null }]);
      }
      if (probeCalls === 3) {
        // deliverSessionNotices claim returns empty batch
        return Promise.resolve([]);
      }
      return Promise.resolve([{ sweepNeeded: false, noticesDue: false, nextWakeAt: null }]);
    });

    try {
      startSessionPlanningWorker();
      await vi.waitFor(() => {
        expect(releaseProbe).toBeDefined();
      });
      expect(transport.ensure).toHaveBeenCalledTimes(1);

      // Delivery-only wake arrives while the idle probe is still in flight.
      wakeSessionPlanningWorker({ immediate: true, prep: false });
      expect(workerState.sessionPlanningWakePending).toBe(true);

      // Stale idle probe finishes reporting no work: must NOT sleep 60m and MUST run immediate follow-up.
      releaseProbe?.();
      releaseProbe = undefined;
      await vi.advanceTimersByTimeAsync(0);

      expect(workerState.sessionPlanningNextIdleProbeAt).toBe(0);
      // Follow-up tick ran probe #2 and delivery claim #3 WITHOUT re-running ensureSessionPlanningWindow!
      expect(probeCalls).toBe(3);
      expect(transport.ensure).toHaveBeenCalledTimes(1);

      // Full wake (prep: true default) DOES re-run ensureSessionPlanningWindow.
      wakeSessionPlanningWorker({ immediate: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.ensure).toHaveBeenCalledTimes(2);
    } finally {
      releaseProbe?.();
    }
  });

  it("re-runs ensureSessionPlanningWindow when a prep wake arrives while ensure is already in flight (#1007)", async () => {
    let releaseEnsure: (() => void) | undefined;
    transport.ensure
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseEnsure = resolve;
          }),
      )
      .mockResolvedValue(undefined);

    try {
      startSessionPlanningWorker();
      expect(transport.ensure).toHaveBeenCalledTimes(1);

      wakeSessionPlanningWorker({ immediate: true });
      releaseEnsure?.();
      releaseEnsure = undefined;
      await vi.advanceTimersByTimeAsync(0);

      expect(transport.ensure).toHaveBeenCalledTimes(2);
    } finally {
      releaseEnsure?.();
    }
  });

  it("resolveSessionPlanningWakeAfterTick never overwrites concurrent wakes or schedules follow-up on shutdown/failure (#1007)", () => {
    expect(
      resolveSessionPlanningWakeAfterTick({
        tickWakeGeneration: 1,
        currentWakeGeneration: 2,
        wakePending: true,
        shutdown: false,
        hasWorker: true,
        tickFailed: false,
        computedNextIdleProbeAt: 999_999,
      }),
    ).toEqual({
      wokeDuringTick: true,
      applyComputedBackoff: false,
      nextIdleProbeAt: 0,
      scheduleFollowUp: true,
    });

    expect(
      resolveSessionPlanningWakeAfterTick({
        tickWakeGeneration: 1,
        currentWakeGeneration: 2,
        wakePending: true,
        shutdown: true,
        hasWorker: true,
        tickFailed: false,
        computedNextIdleProbeAt: 999_999,
      }).scheduleFollowUp,
    ).toBe(false);
  });

  it("treats actionable notices as obsolete and starts no deadline when source.startsAt <= now, offer.startsAt <= now, or source is non-suppressed CANCELLED (#1009)", async () => {
    // 1. In-place earlier cohort move made source.startsAt <= now while offer.cutoffAt is still in the future.
    const movedEarlier = fixture();
    movedEarlier.source.startsAt = now;
    movedEarlier.response.offer.cutoffAt = new Date("2026-11-05T04:00:00Z");
    movedEarlier.response.offer.startsAt = new Date("2026-11-05T04:00:00Z");
    const admittedMoved = await admitSessionNotice(
      movedEarlier.database,
      movedEarlier.notice.id,
      movedEarlier.notice.leaseUntil!,
      null,
    );
    expect(admittedMoved?.obsolete).toBe(true);
    await finishSessionNotice(
      movedEarlier.database,
      movedEarlier.notice.id,
      admittedMoved!.row.attemptId!,
      now,
    );
    expect(transport.mark).not.toHaveBeenCalled();

    // 2. offer.startsAt <= now while offer.cutoffAt > now.
    const startedOffer = fixture();
    startedOffer.response.offer.startsAt = now;
    startedOffer.response.offer.cutoffAt = new Date("2026-11-05T04:00:00Z");
    const admittedOffer = await admitSessionNotice(
      startedOffer.database,
      startedOffer.notice.id,
      startedOffer.notice.leaseUntil!,
      null,
    );
    expect(admittedOffer?.obsolete).toBe(true);
    await finishSessionNotice(
      startedOffer.database,
      startedOffer.notice.id,
      admittedOffer!.row.attemptId!,
      now,
    );
    expect(transport.mark).not.toHaveBeenCalled();

    // 3. Non-suppressed CANCELLED source cohort.
    const cancelledSource = fixture();
    cancelledSource.source.status = "CANCELLED";
    const admittedCancelled = await admitSessionNotice(
      cancelledSource.database,
      cancelledSource.notice.id,
      cancelledSource.notice.leaseUntil!,
      null,
    );
    expect(admittedCancelled?.obsolete).toBe(true);
    await finishSessionNotice(
      cancelledSource.database,
      cancelledSource.notice.id,
      admittedCancelled!.row.attemptId!,
      now,
    );
    expect(transport.mark).not.toHaveBeenCalled();

    // 4. Calendar-suppressed unrescheduled REGULAR source remains actionable for RESCHEDULE,
    //    rescheduled tutoring-pause-suppressed source remains actionable for RESCHEDULE,
    //    rescheduled calendar-only suppressed source is obsolete, and CANCEL is always obsolete when not SCHEDULED.
    const suppressedReschedule = fixture();
    suppressedReschedule.source.status = "CANCELLED";
    suppressedReschedule.source.participants = [
      { id: "part-1", calendarSuppressed: true, tutoringPauseSuppressed: false },
    ];
    const admittedSuppressed = await admitSessionNotice(
      suppressedReschedule.database,
      suppressedReschedule.notice.id,
      suppressedReschedule.notice.leaseUntil!,
      null,
    );
    expect(admittedSuppressed?.obsolete).toBe(false);

    const rescheduledPauseSuppressed = fixture();
    rescheduledPauseSuppressed.source.status = "CANCELLED";
    rescheduledPauseSuppressed.source.rescheduled = true;
    rescheduledPauseSuppressed.source.participants = [
      { id: "part-1", calendarSuppressed: false, tutoringPauseSuppressed: true },
    ];
    const admittedRescheduledPause = await admitSessionNotice(
      rescheduledPauseSuppressed.database,
      rescheduledPauseSuppressed.notice.id,
      rescheduledPauseSuppressed.notice.leaseUntil!,
      null,
    );
    expect(admittedRescheduledPause?.obsolete).toBe(false);

    const rescheduledCalendarSuppressed = fixture();
    rescheduledCalendarSuppressed.source.status = "CANCELLED";
    rescheduledCalendarSuppressed.source.rescheduled = true;
    rescheduledCalendarSuppressed.source.participants = [
      { id: "part-1", calendarSuppressed: true, tutoringPauseSuppressed: false },
    ];
    const admittedRescheduledCal = await admitSessionNotice(
      rescheduledCalendarSuppressed.database,
      rescheduledCalendarSuppressed.notice.id,
      rescheduledCalendarSuppressed.notice.leaseUntil!,
      null,
    );
    expect(admittedRescheduledCal?.obsolete).toBe(true);

    const suppressedCancel = fixture();
    suppressedCancel.source.status = "CANCELLED";
    suppressedCancel.source.participants = [
      { id: "part-1", calendarSuppressed: true, tutoringPauseSuppressed: true },
    ];
    suppressedCancel.response.offer.request.kind = "CANCEL";
    const admittedSuppressedCancel = await admitSessionNotice(
      suppressedCancel.database,
      suppressedCancel.notice.id,
      suppressedCancel.notice.leaseUntil!,
      null,
    );
    expect(admittedSuppressedCancel?.obsolete).toBe(true);
  });
});

describe("non-actionable, obsolete, and retried recipient eligibility (#1457)", () => {
  it("blocks suspended, departed, VIEWER, inactive/revoked-tutor, and unconsented dual-role recipients on non-actionable notices", async () => {
    const scenarios = [
      {
        label: "suspended tutee on schedule_updated",
        event: "schedule_updated",
        dedupeKey: "cohort:c1:1:schedule_updated:tutee:tutee-1",
        context: { isActionable: false, recipientRole: "tutee" },
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.suspendedAt = now;
        },
      },
      {
        label: "departed tutee on cancelled",
        event: "cancelled",
        dedupeKey: "cohort:c1:1:cancelled:tutee:tutee-1",
        context: { isActionable: false, recipientRole: "tutee" },
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.schoolDeparture = { reason: "GRADUATED" };
        },
      },
      {
        label: "VIEWER on accepted",
        event: "accepted",
        dedupeKey: "req-1:2:accepted:tutee:tutee-1",
        context: { isActionable: false, recipientRole: "tutee" },
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.role = "VIEWER";
        },
      },
      {
        label: "inactive tutor on tutor suggestion notice",
        event: "suggestion",
        dedupeKey: "suggestion:sug-1:tutor:tutor-1",
        context: { isActionable: false, recipientRole: "tutor" },
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.role = "TUTOR";
          f.user.tutorId = "tutor-1";
          f.user.tutor = { status: "INACTIVE" };
        },
      },
      {
        label: "revoked tutor on legacy tutor notice lacking context.recipientRole",
        event: "accepted",
        dedupeKey: "req-1:2:accepted:tutor:tutor-1",
        context: { isActionable: false },
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.role = "TUTOR";
          f.user.tutorId = "tutor-1";
          f.user.tutor = { status: "ACTIVE" };
          f.user.tutorAccessRevoked = true;
        },
      },
      {
        label: "tutee without tuteeMember on non-actionable tutee notice",
        event: "schedule_updated",
        dedupeKey: "cohort:c1:1:schedule_updated:tutee:tutee-1",
        context: { isActionable: false, recipientRole: "tutee" },
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.tuteeMember = false;
        },
      },
      {
        label: "unconsented dual-role active tutor on non-actionable tutee notice",
        event: "schedule_updated",
        dedupeKey: "cohort:c1:1:schedule_updated:tutee:tutee-1",
        context: { isActionable: false, recipientRole: "tutee" },
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.role = "TUTOR";
          f.user.tutorId = "tutor-1";
          f.user.tutor = { status: "ACTIVE" };
          f.user.tuteeMember = true;
          transport.findAccountPolicy.mockResolvedValueOnce(null);
        },
      },
      {
        label: "unconsented dual-role revoked/inactive tutor on non-actionable tutee notice",
        event: "cancelled",
        dedupeKey: "cohort:c1:1:cancelled:tutee:tutee-1",
        context: { isActionable: false, recipientRole: "tutee" },
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.role = "TUTOR";
          f.user.tutorId = "former-tutor-1";
          f.user.tutor = { status: "INACTIVE" };
          f.user.tutorAccessRevoked = true;
          f.user.tuteeMember = true;
          transport.findAccountPolicy.mockResolvedValueOnce(null);
        },
      },
      {
        label: "inactive/revoked tutor without tutee-policy on legacy opaque notice",
        event: "stale",
        dedupeKey: "legacy-opaque-key",
        context: { isActionable: false },
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.role = "TUTOR";
          f.user.tutorId = "former-tutor-1";
          f.user.tutor = { status: "INACTIVE" };
          f.user.tutorAccessRevoked = true;
          f.user.tuteeMember = true;
          transport.findAccountPolicy.mockResolvedValueOnce(null);
        },
      },
    ];

    for (const scenario of scenarios) {
      transport.send.mockClear();
      const f = fixture();
      f.notice.responseId = null;
      f.notice.event = scenario.event;
      f.notice.dedupeKey = scenario.dedupeKey;
      f.notice.context = scenario.context;
      scenario.mutate(f);

      await deliverSessionNotices(10, f.database);
      expect(f.notice.status, scenario.label).toBe("BLOCKED");
      expect(transport.send, scenario.label).not.toHaveBeenCalled();
    }
  });

  it("blocks ineligible recipients on obsolete offer notices while still delivering to eligible recipients", async () => {
    const blockedCases = [
      {
        label: "suspended recipient on obsolete offer",
        actorKey: "tutee:tutee-1",
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.suspendedAt = now;
        },
      },
      {
        label: "departed recipient on obsolete offer",
        actorKey: "tutee:tutee-1",
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.schoolDeparture = { reason: "TRANSFERRED" };
        },
      },
      {
        label: "VIEWER recipient on obsolete offer",
        actorKey: "tutee:tutee-1",
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.role = "VIEWER";
        },
      },
      {
        label: "inactive tutor on obsolete tutor offer",
        actorKey: "tutor:tutor-1",
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.role = "TUTOR";
          f.user.tutorId = "tutor-1";
          f.user.tutor = { status: "INACTIVE" };
        },
      },
      {
        label: "revoked tutor on obsolete tutor offer",
        actorKey: "tutor:tutor-1",
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.role = "TUTOR";
          f.user.tutorId = "tutor-1";
          f.user.tutor = { status: "ACTIVE" };
          f.user.tutorAccessRevoked = true;
        },
      },
      {
        label: "unconsented dual-role active tutor on obsolete tutee offer",
        actorKey: "tutee:tutee-1",
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.role = "TUTOR";
          f.user.tutorId = "tutor-other";
          f.user.tutor = { status: "ACTIVE" };
          f.user.tuteeMember = true;
          transport.findAccountPolicy.mockResolvedValueOnce(null);
        },
      },
      {
        label: "unconsented dual-role revoked tutor on obsolete tutee offer",
        actorKey: "tutee:tutee-1",
        mutate: (f: ReturnType<typeof fixture>) => {
          f.user.role = "TUTOR";
          f.user.tutorId = "former-tutor-1";
          f.user.tutor = { status: "INACTIVE" };
          f.user.tutorAccessRevoked = true;
          f.user.tuteeMember = true;
          transport.findAccountPolicy.mockResolvedValueOnce(null);
        },
      },
    ];

    for (const c of blockedCases) {
      transport.send.mockClear();
      const f = fixture();
      f.response.actorKey = c.actorKey;
      f.response.offer.request.status = "CANCELLED"; // forces obsolete (!state.current)
      c.mutate(f);

      await deliverSessionNotices(10, f.database);
      expect(f.notice.status, c.label).toBe("BLOCKED");
      expect(transport.send, c.label).not.toHaveBeenCalled();
    }

    // Eligible dual-role account WITH tutee-policy still receives obsolete offer notice cleanly.
    transport.send.mockClear();
    const eligible = fixture();
    eligible.response.actorKey = "tutee:tutee-1";
    eligible.response.offer.request.status = "CANCELLED";
    eligible.user.role = "TUTOR";
    eligible.user.tutorId = "former-tutor-1";
    eligible.user.tutor = { status: "INACTIVE" };
    eligible.user.tutorAccessRevoked = true;
    eligible.user.tuteeMember = true;
    transport.findAccountPolicy.mockResolvedValueOnce({ id: "pa-1" });

    await deliverSessionNotices(10, eligible.database);
    expect(eligible.notice.status).toBe("SENT");
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(transport.mark).not.toHaveBeenCalled();
  });

  it("blocks admin retrySessionNotice for suspended, departed, VIEWER, inactive/revoked-tutor, and unconsented dual-role owners on non-actionable notices", async () => {
    const blockedRetryCases = [
      {
        label: "suspended owner",
        dedupeKey: "cohort:c1:1:schedule_updated:tutee:tutee-1",
        context: { isActionable: false, recipientRole: "tutee" },
        ownerPatch: { suspendedAt: now },
      },
      {
        label: "departed owner",
        dedupeKey: "cohort:c1:1:schedule_updated:tutee:tutee-1",
        context: { isActionable: false, recipientRole: "tutee" },
        ownerPatch: { schoolDeparture: { reason: "GRADUATED" } },
      },
      {
        label: "VIEWER owner",
        dedupeKey: "cohort:c1:1:schedule_updated:tutee:tutee-1",
        context: { isActionable: false, recipientRole: "tutee" },
        ownerPatch: { role: "VIEWER" },
      },
      {
        label: "inactive tutor owner",
        dedupeKey: "cohort:c1:1:schedule_updated:tutor:tutor-1",
        context: { isActionable: false, recipientRole: "tutor" },
        ownerPatch: { role: "TUTOR", tutorId: "tutor-1", tutor: { status: "INACTIVE" } },
      },
      {
        label: "revoked tutor owner",
        dedupeKey: "cohort:c1:1:schedule_updated:tutor:tutor-1",
        context: { isActionable: false, recipientRole: "tutor" },
        ownerPatch: {
          role: "TUTOR",
          tutorId: "tutor-1",
          tutor: { status: "ACTIVE" },
          tutorAccessRevoked: true,
        },
      },
      {
        label: "unconsented dual-role active tutor owner",
        dedupeKey: "cohort:c1:1:schedule_updated:tutee:tutee-1",
        context: { isActionable: false, recipientRole: "tutee" },
        ownerPatch: {
          role: "TUTOR",
          tutorId: "tutor-1",
          tutor: { status: "ACTIVE" },
          tuteeMember: true,
        },
        policyNull: true,
      },
      {
        label: "unconsented dual-role revoked tutor owner",
        dedupeKey: "cohort:c1:1:schedule_updated:tutee:tutee-1",
        context: { isActionable: false, recipientRole: "tutee" },
        ownerPatch: {
          role: "TUTOR",
          tutorId: "former-tutor-1",
          tutor: { status: "INACTIVE" },
          tutorAccessRevoked: true,
          tuteeMember: true,
        },
        policyNull: true,
      },
    ];

    for (const c of blockedRetryCases) {
      resetRateLimitsForTest();
      const f = fixture();
      f.notice.status = "FAILED";
      f.notice.leaseUntil = null;
      f.notice.attempts = 5;
      f.notice.responseId = null;
      f.notice.event = "schedule_updated";
      f.notice.dedupeKey = c.dedupeKey;
      f.notice.context = c.context;
      if (c.policyNull) transport.findAccountPolicy.mockResolvedValueOnce(null);
      f.raw.user.findUnique
        .mockResolvedValueOnce({ ...f.user, id: "admin-1", role: "ADMIN" })
        .mockResolvedValueOnce({ ...f.user, ...c.ownerPatch });

      expect(
        await retrySessionNotice(f.database, f.notice.id, "admin-1"),
        c.label,
      ).toEqual({ queued: false, status: "BLOCKED" });
      expect(f.notice.status, c.label).toBe("BLOCKED");
      expect(f.raw.auditLog.create, c.label).not.toHaveBeenCalled();
    }

    // Eligible owner on a failed non-actionable notice requeues cleanly.
    resetRateLimitsForTest();
    const ok = fixture();
    ok.notice.status = "FAILED";
    ok.notice.leaseUntil = null;
    ok.notice.attempts = 5;
    ok.notice.responseId = null;
    ok.notice.event = "schedule_updated";
    ok.notice.dedupeKey = "cohort:c1:1:schedule_updated:tutee:tutee-1";
    ok.notice.context = { isActionable: false, recipientRole: "tutee" };
    ok.raw.user.findUnique
      .mockResolvedValueOnce({ ...ok.user, id: "admin-1", role: "ADMIN" })
      .mockResolvedValueOnce({ ...ok.user });
    expect(await retrySessionNotice(ok.database, ok.notice.id, "admin-1")).toEqual({
      queued: true,
      status: "PENDING",
    });
    expect(ok.notice.status).toBe("PENDING");
    expect(ok.raw.auditLog.create).toHaveBeenCalledTimes(1);
  });

  it("handles transferred dedupeKey suffix and pure canDeliverSessionNoticeToAccount helper", () => {
    expect(
      resolveSessionNoticeRecipientRole({
        responseActorKey: null,
        context: {},
        dedupeKey: "req-1:2:proposed:tutee:s1:transfer:op-1",
      }),
    ).toBe("tutee");
    expect(
      canDeliverSessionNoticeToAccount({
        account: { role: "STUDENT", suspendedAt: now, tuteeMember: true },
        role: "tutee",
        hasTuteePolicy: true,
      }),
    ).toBe(false);
    expect(
      canDeliverSessionNoticeToAccount({
        account: {
          role: "TUTOR",
          tutorId: "tutor-1",
          tutor: { status: "ACTIVE" },
          tutorAccessRevoked: false,
          tuteeMember: true,
        },
        role: "tutee",
        hasTuteePolicy: false,
      }),
    ).toBe(false);
    expect(
      canDeliverSessionNoticeToAccount({
        account: {
          role: "TUTOR",
          tutorId: "tutor-1",
          tutor: { status: "INACTIVE" },
          tutorAccessRevoked: true,
          tuteeMember: true,
        },
        role: "tutee",
        hasTuteePolicy: true,
      }),
    ).toBe(true);
    // Active dual-role tutor without tutee-policy is NOT false-blocked on tutor notices.
    expect(
      canDeliverSessionNoticeToAccount({
        account: {
          role: "TUTOR",
          tutorId: "tutor-1",
          tutor: { status: "ACTIVE" },
          tutorAccessRevoked: false,
          tuteeMember: true,
        },
        role: "tutor",
        hasTuteePolicy: false,
      }),
    ).toBe(true);
  });

  it("never false-blocks an active dual-role tutor without tutee-policy on tutor notices (non-actionable, obsolete, retry)", async () => {
    // 1. Non-actionable tutor notice
    const nonActionable = fixture();
    nonActionable.notice.responseId = null;
    nonActionable.notice.event = "schedule_updated";
    nonActionable.notice.dedupeKey = "cohort:c1:1:schedule_updated:tutor:tutor-1";
    nonActionable.notice.context = { isActionable: false, recipientRole: "tutor" };
    nonActionable.user.role = "TUTOR";
    nonActionable.user.tutorId = "tutor-1";
    nonActionable.user.tutor = { status: "ACTIVE" };
    nonActionable.user.tuteeMember = true;
    transport.findAccountPolicy.mockResolvedValue(null);

    await deliverSessionNotices(10, nonActionable.database);
    expect(nonActionable.notice.status).toBe("SENT");
    expect(transport.send).toHaveBeenCalledTimes(1);

    // 2. Obsolete tutor offer notice
    transport.send.mockClear();
    const obsoleteTutor = fixture();
    obsoleteTutor.response.actorKey = "tutor:tutor-1";
    obsoleteTutor.response.offer.request.status = "CANCELLED";
    obsoleteTutor.notice.dedupeKey = "req-1:1:proposed:tutor:tutor-1";
    obsoleteTutor.notice.context = { isActionable: true, recipientRole: "tutor" };
    obsoleteTutor.user.role = "TUTOR";
    obsoleteTutor.user.tutorId = "tutor-1";
    obsoleteTutor.user.tutor = { status: "ACTIVE" };
    obsoleteTutor.user.tuteeMember = true;

    await deliverSessionNotices(10, obsoleteTutor.database);
    expect(obsoleteTutor.notice.status).toBe("SENT");
    expect(transport.send).toHaveBeenCalledTimes(1);

    // 3. Admin retry of failed non-actionable tutor notice
    resetRateLimitsForTest();
    const retryTutor = fixture();
    retryTutor.notice.status = "FAILED";
    retryTutor.notice.leaseUntil = null;
    retryTutor.notice.attempts = 5;
    retryTutor.notice.responseId = null;
    retryTutor.notice.event = "schedule_updated";
    retryTutor.notice.dedupeKey = "cohort:c1:1:schedule_updated:tutor:tutor-1";
    retryTutor.notice.context = { isActionable: false, recipientRole: "tutor" };
    retryTutor.raw.user.findUnique
      .mockResolvedValueOnce({ ...retryTutor.user, id: "admin-1", role: "ADMIN" })
      .mockResolvedValueOnce({
        ...retryTutor.user,
        role: "TUTOR",
        tutorId: "tutor-1",
        tutor: { status: "ACTIVE" },
        tuteeMember: true,
      });

    expect(
      await retrySessionNotice(retryTutor.database, retryTutor.notice.id, "admin-1"),
    ).toEqual({ queued: true, status: "PENDING" });
  });

  it("blocks obsolete and non-actionable notices after participation transfer while keeping newly-inactive owned tutees eligible for cancellations", async () => {
    // 1. Obsolete offer after response transferred to user-new (user-old still has tuteeMember: true)
    const transferredObsolete = fixture();
    transferredObsolete.notice.attemptStartedAt = new Date(now.getTime() - 60_000);
    transferredObsolete.responseExecutions.set(transferredObsolete.response.id, {
      responseId: transferredObsolete.response.id,
      userId: "user-new",
      profileKind: "TUTEE",
      profileId: "tutee-1",
      respondedByUserId: null,
      revision: 1,
      receiptId: "transfer-1",
    });
    transport.owned.mockResolvedValueOnce([]);

    await deliverSessionNotices(10, transferredObsolete.database);
    expect(transferredObsolete.notice.status).toBe("BLOCKED");
    expect(transport.send).not.toHaveBeenCalled();

    // 2. Non-actionable notice after tutee profile transferred away from user-old
    transport.send.mockClear();
    const transferredNonActionable = fixture();
    transferredNonActionable.notice.responseId = null;
    transferredNonActionable.notice.event = "schedule_updated";
    transferredNonActionable.notice.dedupeKey = "cohort:c1:1:schedule_updated:tutee:tutee-1";
    transferredNonActionable.notice.context = { isActionable: false, recipientRole: "tutee" };
    transport.owned.mockResolvedValue([]);

    await deliverSessionNotices(10, transferredNonActionable.database);
    expect(transferredNonActionable.notice.status).toBe("BLOCKED");
    expect(transport.send).not.toHaveBeenCalled();

    // Admin retry of non-actionable notice after profile transfer also returns BLOCKED.
    resetRateLimitsForTest();
    transferredNonActionable.notice.status = "FAILED";
    transferredNonActionable.notice.leaseUntil = null;
    transferredNonActionable.raw.user.findUnique
      .mockResolvedValueOnce({ ...transferredNonActionable.user, id: "admin-1", role: "ADMIN" })
      .mockResolvedValueOnce({ ...transferredNonActionable.user });
    expect(
      await retrySessionNotice(
        transferredNonActionable.database,
        transferredNonActionable.notice.id,
        "admin-1",
      ),
    ).toEqual({ queued: false, status: "BLOCKED" });

    // 3. Non-actionable tutor notice when user now holds a different active tutorId
    transport.send.mockClear();
    const mismatchedTutor = fixture();
    mismatchedTutor.notice.responseId = null;
    mismatchedTutor.notice.event = "accepted";
    mismatchedTutor.notice.dedupeKey = "req-1:2:accepted:tutor:tutor-1";
    mismatchedTutor.notice.context = { isActionable: false, recipientRole: "tutor" };
    mismatchedTutor.user.role = "TUTOR";
    mismatchedTutor.user.tutorId = "tutor-other";
    mismatchedTutor.user.tutor = { status: "ACTIVE" };

    await deliverSessionNotices(10, mismatchedTutor.database);
    expect(mismatchedTutor.notice.status).toBe("BLOCKED");
    expect(transport.send).not.toHaveBeenCalled();

    // 4. Owned tutee whose Tutee.status became INACTIVE still receives non-actionable cancellation notice.
    transport.send.mockClear();
    transport.owned.mockResolvedValue(["tutee-1"]);
    const inactiveOwnedTutee = fixture();
    inactiveOwnedTutee.notice.responseId = null;
    inactiveOwnedTutee.notice.event = "cancelled";
    inactiveOwnedTutee.notice.dedupeKey = "cohort:c1:1:cancelled:tutee:tutee-1";
    inactiveOwnedTutee.notice.context = { isActionable: false, recipientRole: "tutee" };
    inactiveOwnedTutee.raw.tutee.findUnique.mockResolvedValue({ status: "INACTIVE" });

    await deliverSessionNotices(10, inactiveOwnedTutee.database);
    expect(inactiveOwnedTutee.notice.status).toBe("SENT");
    expect(transport.send).toHaveBeenCalledTimes(1);
  });
});

describe("configurable responseWindowHours propagation and fallback (#1464)", () => {
  it("pins admitted responseWindowHours into context and forwards it to markSessionResponseDelivered across setting changes and retries", async () => {
    // 1. Captured context.responseWindowHours (48h) takes precedence over live ProgramTimingSettings (12h)
    //    and forwards 48 into markSessionResponseDelivered so deadline matches the delivered email.
    const captured = fixture();
    captured.notice.context = {
      isActionable: true,
      stage: "A",
      responseWindowHours: 48,
      startsAt: "2026-11-02T04:00:00.000Z",
      endsAt: "2026-11-02T04:45:00.000Z",
      timeZone: "Asia/Shanghai",
    };
    (captured.raw as Record<string, unknown>).programSettings = {
      findUnique: vi.fn(async () => ({ sessionResponseWindowHours: 12 })),
    };

    await deliverSessionNotices(10, captured.database);
    expect(transport.send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(
          "the 48-hour window starts when the notice is sent",
        ) as unknown,
      }),
    );
    expect(transport.mark).toHaveBeenCalledWith(
      captured.database,
      captured.response.id,
      now,
      false,
      48,
    );

    // 2. Legacy actionable notice (no context.responseWindowHours) admitted at 48h pins 48 into context
    //    so a mid-SMTP setting drop to 12h still passes 48 into markSessionResponseDelivered and retries.
    transport.send.mockClear();
    transport.mark.mockClear();
    let liveHours = 48;
    const legacyActionable = fixture();
    (legacyActionable.raw as Record<string, unknown>).programSettings = {
      findUnique: vi.fn(async () => ({ sessionResponseWindowHours: liveHours })),
    };
    const firstAdmit = await admitSessionNotice(
      legacyActionable.database,
      legacyActionable.notice.id,
      legacyActionable.notice.leaseUntil!,
      null,
    );
    expect(firstAdmit?.responseWindowHours).toBe(48);
    expect(firstAdmit?.row.context).toMatchObject({ responseWindowHours: 48 });

    // Lower live setting to 12h during SMTP failure; retry keeps 48h immutable and finishes with 48h.
    liveHours = 12;
    await finishSessionNotice(
      legacyActionable.database,
      legacyActionable.notice.id,
      firstAdmit!.row.attemptId!,
      null,
    );
    legacyActionable.notice.leaseUntil = new Date(now.getTime() + 300_000);
    const retryAdmit = await admitSessionNotice(
      legacyActionable.database,
      legacyActionable.notice.id,
      legacyActionable.notice.leaseUntil,
      legacyActionable.notice.attemptId,
    );
    expect(retryAdmit?.responseWindowHours).toBe(48);
    await finishSessionNotice(
      legacyActionable.database,
      legacyActionable.notice.id,
      retryAdmit!.row.attemptId!,
      now,
    );
    expect(transport.mark).toHaveBeenCalledWith(
      legacyActionable.database,
      legacyActionable.response.id,
      now,
      false,
      48,
    );

    // 3. Legacy non-actionable autoaccepted notice falls back to live ProgramTimingSettings (48h).
    transport.send.mockClear();
    const legacy = fixture();
    legacy.notice.responseId = null;
    legacy.notice.event = "autoaccepted";
    legacy.notice.dedupeKey = "req-1:3:autoaccepted:tutee:tutee-1";
    legacy.notice.context = {
      isActionable: false,
      recipientRole: "tutee",
      startsAt: "2026-11-02T04:00:00.000Z",
      endsAt: "2026-11-02T04:45:00.000Z",
      timeZone: "Asia/Shanghai",
    };
    (legacy.raw as Record<string, unknown>).programSettings = {
      findUnique: vi.fn(async () => ({ sessionResponseWindowHours: 48 })),
    };

    await deliverSessionNotices(10, legacy.database);
    expect(transport.send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(
          "The 48-hour reply window ended after the notice was sent",
        ) as unknown,
      }),
    );
  });
});
