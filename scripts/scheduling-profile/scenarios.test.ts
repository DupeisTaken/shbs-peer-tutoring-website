import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { PrismaClient } from "../../generated/prisma";
import { planningWeeks } from "../../src/lib/session-planning";
import { expectedOperationPopulation } from "./aggregate-partitions.mjs";
import { addDays, fixtureId, type Fixture } from "./fixtures";
import { canonicalizeParity, compareParity } from "./parity";
import {
  runScenario,
  type ScenarioContext,
  type ScenarioName,
  type ScenarioPlanningRuntime,
} from "./scenarios";

function makeFixture(anchor: Date): Fixture {
  const localDate = new Date(anchor.getTime() + 8 * 3_600_000)
    .toISOString()
    .slice(0, 10);
  const weekday = new Date(`${localDate}T00:00:00Z`).getUTCDay() || 7;
  const monday = addDays(localDate, 8 - weekday);
  const pairs = Array.from({ length: 100 }, (_, index) => ({
    id: fixtureId("pairing", index),
    tutorId: fixtureId("tutor", index),
    tutorUserId: fixtureId("tutor-user", index),
    tuteeIds: [
      fixtureId("student", index * 2),
      fixtureId("student", index * 2 + 1),
    ],
    studentUserIds: [
      fixtureId("student-user", index * 2),
      fixtureId("student-user", index * 2 + 1),
    ],
    roomId: fixtureId("room", index),
    dayOfWeek: index < 10 ? 1 : 1 + (index % 5),
  }));
  return {
    anchor,
    monday,
    termId: fixtureId("term"),
    schoolYear: "26-27",
    adminId: fixtureId("admin"),
    slotId: fixtureId("slot"),
    alternateSlotId: fixtureId("slot", 1),
    subjectId: fixtureId("subject"),
    pairs,
    recoveryRootIds: [0, 1, 2, 3, 4].map((index) => fixtureId("root", index)),
  };
}

type HarnessOptions = {
  transport?: "http" | "procedure" | "domain";
  anchor?: Date;
  metadataAware?: boolean;
  maintenanceVersion?: number;
  initialDirtyEvents?: number;
  publicationGeneratedDirtyEvents?: number;
  initialOpenRequests?: number;
  failEmptyTutorCohorts?: boolean;
  failEmptyTuteeCohorts?: boolean;
  failEmptyPostProposalTutorCohorts?: boolean;
  failEmptyPostProposalTuteeCohorts?: boolean;
  failEmptyIdentities?: boolean;
  mutateIdentitiesAfterAgenda?: boolean;
  failStaleReadiness?: boolean;
  failInvalidTriggers?: boolean;
  failColdOrSteadySweepCount?: number;
  failPostProposalSweepCount?: number;
  failSweepAccumulator?: boolean;
  failPostProposalSweepAccumulator?: boolean;
  failPostProposalRetryPending?: boolean;
  mutateDomainDuringPrepareClean?: boolean;
  mutateDomainDuringSteadyRead?: boolean;
};

function createScenarioHarness(options: HarnessOptions = {}) {
  const anchor = options.anchor ?? new Date();
  const transport = options.transport ?? "http";
  const maintenanceVersion = options.maintenanceVersion ?? 4;
  const metadataAware = options.metadataAware ?? true;
  const fixture = makeFixture(anchor);
  const measuredLabels: string[] = [];
  const setupLabels: string[] = [];
  const callLog: string[] = [];
  const preparationStages: string[] = [];

  let published = false;
  let stateRowCommitted = false;
  let publicationVersion: number | null = null;
  let settlementVersion: number | null = null;
  let openRequests = options.initialOpenRequests ?? 0;
  let publicationPending = options.initialDirtyEvents ?? 1510;
  let settlementGlobalPending = options.initialDirtyEvents ?? 1510;
  let settlementRetryPending = 0;
  let domainRevision = 0;
  let identityCheckCount = 0;
  let steadyReadCount = 0;
  let proposed = false;

  const currentWindow = (clock: Date) => ({
    ...planningWeeks(clock, "Asia/Shanghai"),
    timeZone: "Asia/Shanghai",
  });
  let lastWindow = currentWindow(anchor);

  const planning: ScenarioPlanningRuntime = {
    async ensureSessionPlanningWindow(_db, clock = new Date(), opts = {}) {
      callLog.push(
        `ensureSessionPlanningWindow:skipLocks=${Boolean(opts.skipLocksWhenClean)}`,
      );
      lastWindow = currentWindow(clock);
      // Model realistic maintenance.ts behavior: initial pass against a missing
      // state row inserts version 0, appends publication-generated dirty events,
      // and acknowledges only the first 1000 pre-pass visible events.
      const prePassVisible = Math.min(1000, publicationPending);
      if (!published) {
        published = true;
        const generated = options.publicationGeneratedDirtyEvents ?? 992;
        publicationPending += generated;
        settlementGlobalPending += generated;
      }
      publicationPending = Math.max(0, publicationPending - prePassVisible);
      if (!stateRowCommitted) {
        stateRowCommitted = true;
        publicationVersion = 0;
        settlementVersion ??= 0;
      } else {
        publicationVersion = maintenanceVersion;
        if (options.mutateDomainDuringPrepareClean && domainRevision === 0) {
          domainRevision++;
        }
      }
      return {
        ...lastWindow,
        unavailable: 0,
        normalized: 0,
      };
    },
    async sweepSessionPlanning(_db, _clock = new Date(), opts = {}) {
      callLog.push(
        `sweepSessionPlanning:onlyDueOrDirty=${Boolean(opts.onlyDueOrDirty)}`,
      );
      // Model maintenance.ts settlement bootstrap + bounded 1000-event draining.
      if (!stateRowCommitted) {
        stateRowCommitted = true;
        publicationVersion ??= 0;
        settlementVersion = 0;
        settlementGlobalPending += 1; // maintenance-bootstrap event
      } else if (settlementVersion !== maintenanceVersion) {
        settlementVersion = maintenanceVersion;
        settlementGlobalPending += 1; // maintenance-bootstrap event
      }
      const prePassVisible = Math.min(1000, settlementGlobalPending);
      settlementGlobalPending = Math.max(
        0,
        settlementGlobalPending - prePassVisible,
      );
      if (openRequests > 0) {
        if (
          (options.failSweepAccumulator ||
            options.failPostProposalSweepAccumulator) &&
          opts.result
        ) {
          opts.result.failed += 1;
          opts.result.lastError = new Error("Synthetic settlement failure");
        }
        if (options.failPostProposalRetryPending) {
          settlementRetryPending = 1;
        }
        return options.failPostProposalSweepCount ?? openRequests;
      }
      if (options.failSweepAccumulator && opts.result) {
        opts.result.failed += 1;
      }
      return options.failColdOrSteadySweepCount ?? 0;
    },
    async readSessionAgenda(_db, _actor, role) {
      callLog.push(`readSessionAgenda:${role}`);
      // Strictly read-only: never mutates published/pending counters.
      steadyReadCount++;
      if (options.mutateDomainDuringSteadyRead && steadyReadCount === 3) {
        domainRevision++;
      }
      const empty =
        (role === "tutor" && Boolean(options.failEmptyTutorCohorts)) ||
        (role === "tutee" && Boolean(options.failEmptyTuteeCohorts));
      const cohorts = published && !empty ? [{ id: "cohort-1" }] : [];
      return { cohorts } as unknown as Awaited<
        ReturnType<ScenarioPlanningRuntime["readSessionAgenda"]>
      >;
    },
    async markSessionResponseDelivered() {
      return undefined as unknown as Awaited<
        ReturnType<ScenarioPlanningRuntime["markSessionResponseDelivered"]>
      >;
    },
  };

  const readMaintenanceReadiness: NonNullable<
    ScenarioContext["readMaintenanceReadiness"]
  > = async () => {
    if (!metadataAware) {
      return {
        metadataPresent: false,
        openRequests,
        state: options.failInvalidTriggers
          ? {
              triggersValid: false,
              id: null,
              publicationVersion: null,
              settlementVersion: null,
              windowStart: null,
              prepareEnd: null,
              timeZone: null,
              settlementBatchActive: null,
              queuedRequests: null,
              capturedSettlementEvents: null,
              publicationPending: 0,
              settlementGlobalPending: 0,
              settlementRetryPending: 0,
            }
          : null,
      };
    }
    if (options.failStaleReadiness) {
      return {
        metadataPresent: true,
        openRequests,
        state: {
          triggersValid: true,
          id: null,
          publicationVersion: null,
          settlementVersion: null,
          windowStart: null,
          prepareEnd: null,
          timeZone: null,
          settlementBatchActive: null,
          queuedRequests: null,
          capturedSettlementEvents: null,
          publicationPending: 2500,
          settlementGlobalPending: 2500,
          settlementRetryPending: 0,
        },
      };
    }
    return {
      metadataPresent: true,
      openRequests,
      state: {
        triggersValid: !options.failInvalidTriggers,
        id: stateRowCommitted ? "program" : null,
        publicationVersion,
        settlementVersion,
        windowStart: lastWindow.start,
        prepareEnd: lastWindow.prepareEnd,
        timeZone: lastWindow.timeZone,
        settlementBatchActive: false,
        queuedRequests: 0,
        capturedSettlementEvents: 0,
        publicationPending,
        settlementGlobalPending,
        settlementRetryPending,
      },
    };
  };

  const db = {
    sessionPlanCohort: {
      async findMany() {
        if (!published || options.failEmptyIdentities) return [];
        identityCheckCount++;
        if (options.mutateIdentitiesAfterAgenda && identityCheckCount >= 2) {
          return [{ id: "cohort-1" }, { id: "cohort-mutated" }];
        }
        return [{ id: "cohort-1" }, { id: "cohort-2" }];
      },
      async findFirstOrThrow() {
        return {
          id: "cohort-1",
          version: 1,
          startsAt: new Date(`${addDays(fixture.monday, 0)}T07:00:00Z`),
        };
      },
    },
    sessionPlan: {
      async findMany() {
        return published ? [{ id: "plan-1" }] : [];
      },
    },
    sessionPlanContinuationMember: {
      async createMany() {
        return { count: 0 };
      },
    },
  } as unknown as PrismaClient;

  const caller: ScenarioContext["caller"] = () =>
    ({
      sessionPlanning: {
        async agenda({ role }: { role: "tutor" | "tutee" }) {
          callLog.push(`caller.agenda:${role}`);
          if (options.mutateDomainDuringSteadyRead && !proposed) {
            domainRevision++;
          }
          const empty =
            (proposed &&
              ((role === "tutor" &&
                Boolean(options.failEmptyPostProposalTutorCohorts)) ||
                (role === "tutee" &&
                  Boolean(options.failEmptyPostProposalTuteeCohorts)))) ||
            (!proposed &&
              ((role === "tutor" && Boolean(options.failEmptyTutorCohorts)) ||
                (role === "tutee" && Boolean(options.failEmptyTuteeCohorts))));
          const cohorts = published && !empty ? [{ id: "cohort-1" }] : [];
          return { cohorts };
        },
        async propose() {
          callLog.push("caller.propose");
          proposed = true;
          openRequests = 1;
          publicationPending = 3;
          settlementGlobalPending = 3;
          return { id: "req-warm-1" };
        },
      },
    }) as unknown as ReturnType<ScenarioContext["caller"]>;

  const ctx: ScenarioContext = {
    db,
    fixture,
    caller,
    async measure(label, operation) {
      const normalized = label.startsWith("procedure:")
        ? `${transport}:${label.slice("procedure:".length)}`
        : label;
      if (normalized.startsWith("setup:")) setupLabels.push(normalized);
      else measuredLabels.push(normalized);
      return operation();
    },
    receiptInputs: [],
    pairingCreations: [],
    transport,
    maintenance: {
      metadataAware,
      version: metadataAware ? maintenanceVersion : null,
    },
    async captureDomain() {
      return { published, domainRevision };
    },
    recordPreparationEvidence(stage) {
      preparationStages.push(stage);
    },
    planning,
    readMaintenanceReadiness,
  };

  return {
    ctx,
    measuredLabels,
    setupLabels,
    callLog,
    preparationStages,
    remainingDirty: () => ({ publicationPending, settlementGlobalPending }),
  };
}

function labelCounts(labels: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const label of labels) {
    counts[label] = (counts[label] ?? 0) + 1;
  }
  return counts;
}

void test("cold explicitly exercises worker publication and sweep separately from read-only agendas across transports", async () => {
  for (const transport of ["http", "procedure", "domain"] as const) {
    const run = createScenarioHarness({ transport });
    await runScenario("cold", run.ctx);
    const prefix = transport === "domain" ? "domain" : transport;
    assert.deepEqual(run.measuredLabels, [
      "domain:cold-worker-publication",
      "domain:cold-worker-sweep",
      `${prefix}:cold-tutor-agenda`,
      `${prefix}:after-cold-tutee-agenda`,
    ]);
    if (transport === "http") {
      assert.deepEqual(
        labelCounts(run.measuredLabels),
        expectedOperationPopulation("cold"),
      );
      assert.deepEqual(run.callLog, [
        "ensureSessionPlanningWindow:skipLocks=true",
        "sweepSessionPlanning:onlyDueOrDirty=true",
        "caller.agenda:tutor",
        "caller.agenda:tutee",
      ]);
    }
  }

  for (const [opts, pattern] of [
    [{ failEmptyTutorCohorts: true }, /Cold tutor agenda must project/],
    [{ failEmptyTuteeCohorts: true }, /After-cold tutee agenda must project/],
    [{ failColdOrSteadySweepCount: 1 }, /must observe zero open requests/],
    [{ failSweepAccumulator: true }, /failed request settlement/],
  ] as const) {
    const bad = createScenarioHarness({ transport: "http", ...opts });
    await assert.rejects(() => runScenario("cold", bad.ctx), pattern);
  }
});

void test("sunday drains realistic publication-generated queues via four fixed worker passes and supports v3 and metadata-unaware baselines", async () => {
  // Realistic Sunday 3-week load (~1510 seed + ~1488 generated + 1 bootstrap = ~2999 dirty events).
  for (const variant of [
    { maintenanceVersion: 4, metadataAware: true },
    { maintenanceVersion: 3, metadataAware: true },
    { metadataAware: false },
  ]) {
    const sunday = createScenarioHarness({
      transport: "http",
      anchor: new Date("2026-11-02T04:00:00Z"),
      initialDirtyEvents: 1510,
      publicationGeneratedDirtyEvents: 1488,
      ...variant,
    });
    await runScenario("sunday", sunday.ctx);
    assert.deepEqual(
      labelCounts(sunday.measuredLabels),
      expectedOperationPopulation("sunday"),
    );
    assert.deepEqual(sunday.measuredLabels, [
      "domain:sunday-worker-publication",
      "domain:sunday-worker-sweep",
      "domain:sunday-cold-agenda",
      "domain:sunday-second-agenda",
      "domain:sunday-steady-clean-worker-publication",
      "domain:sunday-steady-clean-worker-sweep",
      "domain:sunday-steady-clean-agenda",
    ]);
    assert.deepEqual(sunday.setupLabels, [
      "setup:sunday-clean:fixed-pass-1:publication",
      "setup:sunday-clean:fixed-pass-1:sweep",
      "setup:sunday-clean:fixed-pass-2:publication",
      "setup:sunday-clean:fixed-pass-2:sweep",
      "setup:sunday-clean:fixed-pass-3:publication",
      "setup:sunday-clean:fixed-pass-3:sweep",
      "setup:sunday-clean:fixed-pass-4:publication",
      "setup:sunday-clean:fixed-pass-4:sweep",
    ]);
    assert.equal(
      sunday.callLog.filter((entry) => entry.startsWith("readSessionAgenda:"))
        .length,
      3,
      "Sunday must invoke readSessionAgenda only for measured read-only agendas, never inside prepareClean",
    );
    assert.deepEqual(sunday.remainingDirty(), {
      publicationPending: 0,
      settlementGlobalPending: 0,
    });
    assert.ok(sunday.preparationStages.includes("sunday-clean:certified"));
    assert.ok(
      sunday.preparationStages.includes("sunday-clean:after-measurement"),
    );
  }

  for (const [opts, pattern] of [
    [{ failEmptyIdentities: true }, /must materialize scheduled cohorts/],
    [{ mutateIdentitiesAfterAgenda: true }, /Expected values/],
    [
      { failStaleReadiness: true },
      /Steady state not established: publication version/,
    ],
    // Over-capacity queue (> 5000 events cannot drain in 1 initial + 4 passes): must fail closed.
    [
      { initialDirtyEvents: 4500, publicationGeneratedDirtyEvents: 1500 },
      /Steady state not established: publication backlog remains/,
    ],
    [
      { mutateDomainDuringPrepareClean: true },
      /Clean warm preparation changed domain\/audit\/recovery evidence/,
    ],
    [
      { mutateDomainDuringSteadyRead: true },
      /Steady Sunday agenda and clean worker maintenance changed domain\/audit\/recovery evidence/,
    ],
    [
      { metadataAware: false, failInvalidTriggers: true },
      /Maintenance trigger inventory is not verified/,
    ],
    [
      { metadataAware: false, initialOpenRequests: 1 },
      /Sunday worker sweep must observe zero open requests|Empty-request preparation/,
    ],
  ] as const) {
    const bad = createScenarioHarness({
      anchor: new Date("2026-11-02T04:00:00Z"),
      ...opts,
    });
    await assert.rejects(() => runScenario("sunday", bad.ctx), pattern);
  }
});

void test("warm drains via worker passes, orders post-proposal worker maintenance before read-only agendas, and rejects failed or retried settlements", async () => {
  const warm = createScenarioHarness({
    transport: "http",
    initialDirtyEvents: 1510,
    publicationGeneratedDirtyEvents: 1488,
  });
  await runScenario("warm", warm.ctx);
  assert.deepEqual(
    labelCounts(warm.measuredLabels),
    expectedOperationPopulation("warm"),
  );
  assert.deepEqual(warm.measuredLabels, [
    "http:steady-clean-tutor-agenda",
    "http:steady-clean-tutee-agenda",
    "domain:steady-clean-worker-publication",
    "domain:steady-clean-worker-sweep",
    "http:warm-pending-offer",
    "domain:post-proposal-publication-recheck",
    "domain:post-proposal-worker-sweep",
    "http:post-proposal-first-agenda",
    "http:post-proposal-second-agenda",
  ]);
  assert.deepEqual(warm.setupLabels, [
    "setup:publication",
    "setup:ordinary-clean:fixed-pass-1:publication",
    "setup:ordinary-clean:fixed-pass-1:sweep",
    "setup:ordinary-clean:fixed-pass-2:publication",
    "setup:ordinary-clean:fixed-pass-2:sweep",
    "setup:ordinary-clean:fixed-pass-3:publication",
    "setup:ordinary-clean:fixed-pass-3:sweep",
    "setup:ordinary-clean:fixed-pass-4:publication",
    "setup:ordinary-clean:fixed-pass-4:sweep",
  ]);
  assert.equal(
    warm.callLog.filter((entry) => entry.startsWith("readSessionAgenda:"))
      .length,
    0,
    "Warm prepareClean must use worker maintenance, never readSessionAgenda",
  );
  assert.ok(warm.preparationStages.includes("ordinary-clean:certified"));
  assert.ok(
    warm.preparationStages.includes("ordinary-clean:after-measurement"),
  );
  assert.ok(warm.preparationStages.includes("warm-post-proposal:after-sweep"));

  // Proposal witness must satisfy both current and historical 967a3875 Zod key orders.
  assert.equal(warm.ctx.receiptInputs.length, 1);
  const receipt = warm.ctx.receiptInputs[0]!;
  assert.equal(receipt.alternateInputs?.length, 1);
  const currentHash = createHash("sha256")
    .update(JSON.stringify(receipt.input))
    .digest("hex");
  const historicalHash = createHash("sha256")
    .update(JSON.stringify(receipt.alternateInputs?.[0]))
    .digest("hex");
  assert.notEqual(currentHash, historicalHash);
  const verifyHash = (payloadHash: string) =>
    canonicalizeParity(
      {
        SessionPlanningReceipt: [
          {
            actorId: receipt.actorId,
            clientKey: receipt.clientKey,
            payloadHash,
            result: { id: "req-warm-1" },
          },
        ],
      },
      { receiptInputs: [receipt] },
    );
  compareParity(verifyHash(historicalHash), verifyHash(currentHash));

  for (const [opts, pattern] of [
    [{ failPostProposalSweepCount: 0 }, /must visit the open request/],
    [{ failPostProposalSweepCount: 2 }, /must visit the open request/],
    [{ failPostProposalSweepAccumulator: true }, /failed request settlement/],
    [{ failPostProposalRetryPending: true }, /left a queued settlement retry/],
    [{ failEmptyTutorCohorts: true }, /Steady warm tutor agenda must project/],
    [{ failEmptyTuteeCohorts: true }, /Steady warm tutee agenda must project/],
    [
      { failEmptyPostProposalTutorCohorts: true },
      /Post-proposal tutor agenda must project/,
    ],
    [
      { failEmptyPostProposalTuteeCohorts: true },
      /Post-proposal tutee agenda must project/,
    ],
    [
      { mutateDomainDuringSteadyRead: true },
      /Steady agendas and clean worker maintenance changed domain\/audit\/recovery evidence/,
    ],
    [
      { initialOpenRequests: 1 },
      /Empty-request preparation cannot add baseline request visits/,
    ],
    // Over-capacity queue (> 4000 settlementPending after setup:publication without pre-sweep): fails closed.
    [
      { initialDirtyEvents: 3500, publicationGeneratedDirtyEvents: 1500 },
      /Steady state not established: (?:publication|settlement) backlog remains/,
    ],
  ] as const) {
    const bad = createScenarioHarness({ transport: "http", ...opts });
    await assert.rejects(() => runScenario("warm", bad.ctx), pattern);
  }
});

void test("expectedOperationPopulation separates worker maintenance labels from read-only agenda labels across cold, warm and sunday", () => {
  const checks: {
    scenario: ScenarioName;
    worker: string[];
    reads: string[];
  }[] = [
    {
      scenario: "cold",
      worker: ["domain:cold-worker-publication", "domain:cold-worker-sweep"],
      reads: ["http:cold-tutor-agenda", "http:after-cold-tutee-agenda"],
    },
    {
      scenario: "warm",
      worker: [
        "domain:steady-clean-worker-publication",
        "domain:steady-clean-worker-sweep",
        "domain:post-proposal-publication-recheck",
        "domain:post-proposal-worker-sweep",
      ],
      reads: [
        "http:steady-clean-tutor-agenda",
        "http:steady-clean-tutee-agenda",
        "http:post-proposal-first-agenda",
        "http:post-proposal-second-agenda",
      ],
    },
    {
      scenario: "sunday",
      worker: [
        "domain:sunday-worker-publication",
        "domain:sunday-worker-sweep",
        "domain:sunday-steady-clean-worker-publication",
        "domain:sunday-steady-clean-worker-sweep",
      ],
      reads: [
        "domain:sunday-cold-agenda",
        "domain:sunday-second-agenda",
        "domain:sunday-steady-clean-agenda",
      ],
    },
  ];
  for (const { scenario, worker, reads } of checks) {
    const population = expectedOperationPopulation(scenario);
    for (const label of [...worker, ...reads]) {
      assert.equal(
        population[label],
        1,
        `${scenario} must measure ${label} once per round`,
      );
    }
  }
});
