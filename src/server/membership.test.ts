import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import type { DomainDb, TransactionDb } from "./transactions";

vi.mock("./school-departure", () => ({
  requireSchoolParticipation: vi.fn(async () => undefined),
}));
vi.mock("./participant-source-restrictions", () => ({
  requireParticipantSourceParticipation: vi.fn(async () => undefined),
}));
vi.mock("./participant-execution", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    executionParticipantId: vi.fn(async (_tx, _kind, id: string) => id),
  };
});
vi.mock("./recovery/checkpoint", () => ({
  withAutomaticRecoveryCheckpoint: vi.fn(
    async (_tx, _spec, _actor, fn: () => Promise<unknown>) => fn(),
  ),
}));
vi.mock("./program/features", () => ({
  assertFeatureEnabled: vi.fn(async () => undefined),
}));
vi.mock("~/server/account-profile", () => ({
  lockAccountProfile: vi.fn(async () => undefined),
}));
vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: vi.fn(async () => undefined),
}));
vi.mock("~/server/academics", () => ({
  requireAcademicConfirmation: vi.fn(async () => undefined),
}));
vi.mock("~/server/policy-acceptance", () => ({
  lockPolicy: vi.fn(async () => undefined),
  requirePolicy: vi.fn(async () => undefined),
}));
vi.mock("./notifications/create", () => ({
  managementReviewSourceLink: vi.fn(() => "/admin"),
  notifyAdmins: vi.fn(async () => undefined),
  notifyUsers: vi.fn(async () => undefined),
}));
vi.mock("./audit/log", () => ({
  recordAudit: vi.fn(async () => undefined),
}));
vi.mock("./recovery/delivery-effects", () => ({
  withRecoveryDeliverySource: vi.fn(async (_tx, _src, fn: () => Promise<unknown>) => fn()),
}));
vi.mock("~/server/program/timing-settings-reader", () => ({
  getProgramTimingSettings: vi.fn(async () => ({ optOutCooldownDays: 7 })),
}));
vi.mock("./transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    inTransaction: vi.fn(async (db: DomainDb, fn: (tx: TransactionDb) => Promise<unknown>) =>
      fn(db),
    ),
    lockEntity: vi.fn(async () => undefined),
  };
});

import { requireParticipantSourceParticipation } from "./participant-source-restrictions";
import { executionParticipantId } from "./participant-execution";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { decideMembership, requestMembership } from "./membership";

function makeCrewTx(userOverrides: Record<string, unknown> = {}) {
  const userRow = {
    id: "crew-1",
    name: "Crew Member",
    role: "CREW",
    crewStatus: "OPTED_OUT",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    ...userOverrides,
  };
  const actorRow = {
    name: "Admin",
    username: "admin",
    role: "ADMIN",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  };
  const requestRow = {
    id: "req-1",
    userId: "crew-1",
    kind: "REENTRY",
    state: "PENDING",
    eligibleAt: null as Date | null,
  };
  return {
    $queryRaw: vi.fn(async () => []),
    crewStatusRequest: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "created-crew-req",
        ...data,
      })),
      findUniqueOrThrow: vi.fn(async () => requestRow),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    user: {
      findUniqueOrThrow: vi.fn(async () => userRow),
      findUnique: vi.fn(async () => actorRow),
      update: vi.fn(async () => userRow),
    },
  };
}

function makeTutorTx(ownerOverrides: Record<string, unknown> | null = {}) {
  const tutorRow = {
    id: "tutor-1",
    englishName: "Tutor One",
    status: "OPTED_OUT",
  };
  const ownerRow =
    ownerOverrides === null
      ? null
      : {
          id: "owner-1",
          role: "TUTOR",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          tutorAccessRevoked: false,
          ...ownerOverrides,
        };
  const actorRow = {
    name: "Admin",
    username: "admin",
    role: "ADMIN",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  };
  const requestRow = {
    id: "req-1",
    tutorId: "tutor-1",
    kind: "REENTRY",
    state: "PENDING",
    eligibleAt: null as Date | null,
  };
  return {
    $queryRaw: vi.fn(async () => []),
    tutorStatusRequest: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "created-tutor-req",
        ...data,
      })),
      findUniqueOrThrow: vi.fn(async () => requestRow),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    tutor: {
      findUniqueOrThrow: vi.fn(async () => tutorRow),
      update: vi.fn(async () => tutorRow),
    },
    user: {
      findUnique: vi.fn(async (args: { where: { id?: string; tutorId?: string } }) =>
        args.where.tutorId ? ownerRow : actorRow,
      ),
    },
  };
}

describe("decideMembership REENTRY guards (#1110)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(executionParticipantId).mockImplementation(
      async (_tx, _kind, id: string) => id,
    );
  });

  it.each([
    ["suspended", { suspendedAt: new Date() }],
    ["VIEWER", { role: "VIEWER" }],
  ])("rejects Crew REENTRY approval for %s account with zero writes, while allowing denial", async (_label, overrides) => {
    const txApprove = makeCrewTx(overrides);
    await expect(
      decideMembership(
        txApprove as unknown as DomainDb,
        "crew",
        "req-1",
        true,
        { id: "admin-1", name: "Admin" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(txApprove.crewStatusRequest.updateMany).not.toHaveBeenCalled();
    expect(txApprove.user.update).not.toHaveBeenCalled();

    const txDeny = makeCrewTx(overrides);
    await expect(
      decideMembership(
        txDeny as unknown as DomainDb,
        "crew",
        "req-1",
        false,
        { id: "admin-1", name: "Admin" },
      ),
    ).resolves.toEqual({ ok: true });
    expect(txDeny.crewStatusRequest.updateMany).toHaveBeenCalledOnce();
  });

  it.each([
    ["suspended", { suspendedAt: new Date() }],
    ["VIEWER", { role: "VIEWER" }],
    ["tutorAccessRevoked", { tutorAccessRevoked: true }],
  ])("rejects Tutor REENTRY approval for %s owner with zero writes, while allowing denial", async (_label, overrides) => {
    const txApprove = makeTutorTx(overrides);
    await expect(
      decideMembership(
        txApprove as unknown as DomainDb,
        "tutor",
        "req-1",
        true,
        { id: "admin-1", name: "Admin" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(txApprove.tutorStatusRequest.updateMany).not.toHaveBeenCalled();
    expect(txApprove.tutor.update).not.toHaveBeenCalled();

    const txDeny = makeTutorTx(overrides);
    await expect(
      decideMembership(
        txDeny as unknown as DomainDb,
        "tutor",
        "req-1",
        false,
        { id: "admin-1", name: "Admin" },
      ),
    ).resolves.toEqual({ ok: true });
    expect(txDeny.tutorStatusRequest.updateMany).toHaveBeenCalledOnce();
  });

  it("enforces requireParticipantSourceParticipation (even on unowned Tutor) and blocks consolidated Tutor sources", async () => {
    vi.mocked(requireParticipantSourceParticipation).mockRejectedValueOnce(
      new TRPCError({ code: "FORBIDDEN" }),
    );
    const unownedTx = makeTutorTx(null);
    await expect(
      decideMembership(
        unownedTx as unknown as DomainDb,
        "tutor",
        "req-1",
        true,
        { id: "admin-1", name: "Admin" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(requireParticipantSourceParticipation).toHaveBeenCalledWith(
      unownedTx,
      "TUTOR",
      "tutor-1",
    );
    expect(unownedTx.tutor.update).not.toHaveBeenCalled();

    vi.mocked(executionParticipantId).mockResolvedValueOnce("tutor-canonical");
    const consolidatedTx = makeTutorTx({});
    await expect(
      decideMembership(
        consolidatedTx as unknown as DomainDb,
        "tutor",
        "req-1",
        true,
        { id: "admin-1", name: "Admin" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(consolidatedTx.tutor.update).not.toHaveBeenCalled();

    const eligibleTx = makeTutorTx({});
    await expect(
      decideMembership(
        eligibleTx as unknown as DomainDb,
        "tutor",
        "req-1",
        true,
        { id: "admin-1", name: "Admin" },
      ),
    ).resolves.toEqual({ ok: true });
    expect(eligibleTx.tutor.update).toHaveBeenCalledWith({
      where: { id: "tutor-1" },
      data: { status: "ACTIVE" },
    });
  });

  it("stamps eligibleAt and cooldownActive from configured optOutCooldownDays (0 and 2 days) and enforces stamped deadlines on Tutor and Crew (#1500)", async () => {
    // 1. requestMembership stamps 48h + cooldownActive=true when optOutCooldownDays=2.
    vi.mocked(getProgramTimingSettings).mockResolvedValueOnce({
      optOutCooldownDays: 2,
    } as never);
    const activeTutorTx = makeTutorTx({});
    activeTutorTx.tutor.findUniqueOrThrow.mockResolvedValue({
      id: "tutor-1",
      englishName: "Tutor One",
      status: "ACTIVE",
    });
    const before2d = Date.now();
    const res2d = await requestMembership(
      activeTutorTx as unknown as DomainDb,
      { kind: "tutor", id: "tutor-1" },
      "OPT_OUT",
    );
    expect(res2d.cooldownActive).toBe(true);
    expect(res2d.eligibleAt).toBeInstanceOf(Date);
    expect(res2d.eligibleAt!.getTime() - before2d).toBeGreaterThanOrEqual(
      48 * 60 * 60 * 1000 - 1_000,
    );
    expect(res2d.eligibleAt!.getTime() - before2d).toBeLessThanOrEqual(
      48 * 60 * 60 * 1000 + 5_000,
    );

    // 2. requestMembership stamps immediate eligibleAt + cooldownActive=false when optOutCooldownDays=0.
    vi.mocked(getProgramTimingSettings).mockResolvedValueOnce({
      optOutCooldownDays: 0,
    } as never);
    const activeCrewTx = makeCrewTx({ crewStatus: "ACTIVE" });
    const before0d = Date.now();
    const res0d = await requestMembership(
      activeCrewTx as unknown as DomainDb,
      { kind: "crew", id: "crew-1" },
      "OPT_OUT",
    );
    expect(res0d.cooldownActive).toBe(false);
    expect(res0d.eligibleAt).toBeInstanceOf(Date);
    expect(Math.abs(res0d.eligibleAt!.getTime() - before0d)).toBeLessThan(5_000);

    // 3. decideMembership rejects early OPT_OUT approval for both Tutor and Crew with duration-neutral copy.
    const futureEligibleAt = new Date(Date.now() + 48 * 60 * 60 * 1000);
    const tutorTx = makeTutorTx({});
    tutorTx.tutor.findUniqueOrThrow.mockResolvedValue({
      id: "tutor-1",
      englishName: "Tutor One",
      status: "ACTIVE",
    });
    tutorTx.tutorStatusRequest.findUniqueOrThrow.mockResolvedValue({
      id: "req-opt-out",
      tutorId: "tutor-1",
      kind: "OPT_OUT",
      state: "PENDING",
      eligibleAt: futureEligibleAt,
    });
    await expect(
      decideMembership(
        tutorTx as unknown as DomainDb,
        "tutor",
        "req-opt-out",
        true,
        { id: "admin-1", name: "Admin" },
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "The opt-out cooldown hasn't elapsed yet.",
    });
    expect(tutorTx.tutor.update).not.toHaveBeenCalled();

    const crewEarlyTx = makeCrewTx({ crewStatus: "ACTIVE" });
    crewEarlyTx.crewStatusRequest.findUniqueOrThrow.mockResolvedValue({
      id: "crew-opt-out",
      userId: "crew-1",
      kind: "OPT_OUT",
      state: "PENDING",
      eligibleAt: futureEligibleAt,
    });
    await expect(
      decideMembership(
        crewEarlyTx as unknown as DomainDb,
        "crew",
        "crew-opt-out",
        true,
        { id: "admin-1", name: "Admin" },
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "The opt-out cooldown hasn't elapsed yet.",
    });
    expect(crewEarlyTx.user.update).not.toHaveBeenCalled();

    // 4. An existing request whose stamped eligibleAt has elapsed is approvable even if settings later increase.
    vi.mocked(getProgramTimingSettings).mockResolvedValueOnce({
      optOutCooldownDays: 30,
    } as never);
    const elapsedTutorTx = makeTutorTx({});
    elapsedTutorTx.tutor.findUniqueOrThrow.mockResolvedValue({
      id: "tutor-1",
      englishName: "Tutor One",
      status: "ACTIVE",
    });
    elapsedTutorTx.tutorStatusRequest.findUniqueOrThrow.mockResolvedValue({
      id: "req-opt-out-elapsed",
      tutorId: "tutor-1",
      kind: "OPT_OUT",
      state: "PENDING",
      eligibleAt: new Date(Date.now() - 60_000),
    });
    await expect(
      decideMembership(
        elapsedTutorTx as unknown as DomainDb,
        "tutor",
        "req-opt-out-elapsed",
        true,
        { id: "admin-1", name: "Admin" },
      ),
    ).resolves.toEqual({ ok: true });
    expect(elapsedTutorTx.tutor.update).toHaveBeenCalledWith({
      where: { id: "tutor-1" },
      data: { status: "OPTED_OUT" },
    });
  });
});
