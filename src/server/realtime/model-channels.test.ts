import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isNotifyTrackedModel,
  notificationsForModelMutation,
  SCHEDULE_MODELS,
  SCHEDULING_DIRTY_SOURCE_MODELS,
  WRITE_METHODS,
} from "./model-channels";

describe("notificationsForModelMutation auth-revoke filtering", () => {
  it("never emits shbs_auth_revoke on user create/createMany/createManyAndReturn", () => {
    for (const method of ["create", "createMany", "createManyAndReturn"]) {
      expect(
        notificationsForModelMutation("user", method, [
          { data: { email: "new@example.com", role: "STUDENT" } },
        ]),
      ).toEqual([
        { channel: "shbs_workers", payload: "session_planning" },
        { channel: "shbs_workers", payload: "scheduled_refresh" },
        { channel: "shbs_workers", payload: "notifications" },
      ]);
    }
  });

  it("does not emit shbs_auth_revoke on profile-only user updates", () => {
    expect(
      notificationsForModelMutation("user", "update", [
        {
          where: { id: "user-1" },
          data: { name: "Updated Name", profileVersion: { increment: 1 } },
        },
      ]),
    ).toEqual([
      { channel: "shbs_workers", payload: "session_planning" },
      { channel: "shbs_workers", payload: "scheduled_refresh" },
      { channel: "shbs_workers", payload: "notifications" },
    ]);

    expect(
      notificationsForModelMutation("user", "update", [
        {
          where: { id: "user-1" },
          data: { emailLocale: "zh", username: "new-handle" },
        },
      ]),
    ).toEqual([
      { channel: "shbs_workers", payload: "session_planning" },
      { channel: "shbs_workers", payload: "scheduled_refresh" },
      { channel: "shbs_workers", payload: "notifications" },
    ]);

    expect(
      notificationsForModelMutation("user", "updateMany", [
        { where: { id: "user-1" }, data: { emailLocale: "en", role: undefined } },
      ]),
    ).toEqual([
      { channel: "shbs_workers", payload: "session_planning" },
      { channel: "shbs_workers", payload: "scheduled_refresh" },
      { channel: "shbs_workers", payload: "notifications" },
    ]);
  });

  it("emits shbs_auth_revoke on suspendedAt, sessionVersion, and all auth-sensitive user fields", () => {
    const authDatas: Array<Record<string, unknown>> = [
      { role: "ADMIN" },
      { tutorId: "tutor-1" },
      { tutorAccessRevoked: true },
      { tuteeMember: false },
      { crewStatus: "INACTIVE" },
      { canTranslate: true },
      { sessionVersion: { increment: 1 } },
      { twoFactorEnabled: true },
      { twoFactorEnabled: false },
      { sessionRevokedAt: new Date("2026-10-26T08:00:00Z") },
      { suspendedAt: new Date("2026-10-26T08:00:00Z") },
      { suspendedAt: null },
      { recoveryVoidedAt: new Date("2026-10-26T08:00:00Z") },
      { historyAccessRevision: { increment: 1 } },
      { passwordHash: "$2b$10$newhash" },
      { mustChangePassword: true },
      { emailVerifiedAt: null },
      { emailVerifiedAt: new Date("2026-10-26T08:00:00Z") },
    ];
    for (const data of authDatas) {
      expect(
        notificationsForModelMutation("user", "update", [
          { where: { id: "user-7" }, data },
        ]),
      ).toEqual([
        { channel: "shbs_workers", payload: "session_planning" },
        { channel: "shbs_workers", payload: "scheduled_refresh" },
        { channel: "shbs_workers", payload: "notifications" },
        { channel: "shbs_auth_revoke", payload: "user-7" },
      ]);
    }

    // Retiring a user into mergedIntoId also revokes the surviving account whose
    // sessionVersion & historyAccessRevision are bumped by PostgreSQL triggers.
    expect(
      notificationsForModelMutation("user", "update", [
        { where: { id: "user-7" }, data: { mergedIntoId: "user-2" } },
      ]),
    ).toEqual([
      { channel: "shbs_workers", payload: "session_planning" },
      { channel: "shbs_workers", payload: "scheduled_refresh" },
      { channel: "shbs_workers", payload: "notifications" },
      { channel: "shbs_auth_revoke", payload: "user-7" },
      { channel: "shbs_auth_revoke", payload: "user-2" },
    ]);
  });

  it("checks upsert.update, fails safe on missing/non-plain data, and keeps delete + other revoke models", () => {
    expect(
      notificationsForModelMutation("user", "upsert", [
        {
          where: { id: "user-3" },
          create: { email: "a@example.com", role: "TUTOR" },
          update: { name: "Only Name" },
        },
      ]),
    ).toEqual([
      { channel: "shbs_workers", payload: "session_planning" },
      { channel: "shbs_workers", payload: "scheduled_refresh" },
      { channel: "shbs_workers", payload: "notifications" },
    ]);

    expect(
      notificationsForModelMutation("user", "upsert", [
        {
          where: { id: "user-3" },
          create: { email: "a@example.com", role: "TUTOR" },
          update: { role: "COORDINATOR" },
        },
      ]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "user-3" });

    expect(
      notificationsForModelMutation("user", "update", [{ where: { id: "user-3" } }]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "user-3" });
    expect(
      notificationsForModelMutation("user", "update", [{ where: { id: "user-3" }, data: new Date() }]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "user-3" });
    expect(
      notificationsForModelMutation("user", "delete", [{ where: { id: "user-5" } }]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "user-5" });
    expect(
      notificationsForModelMutation("user", "deleteMany", [{}]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "*" });
    expect(
      notificationsForModelMutation("schoolDeparture", "create", [{ data: { userId: "user-6" } }]),
    ).toContainEqual({ channel: "shbs_auth_revoke", payload: "user-6" });
    expect(
      notificationsForModelMutation("retiredHistoryOwnership", "create", [{}]),
    ).toEqual([
      { channel: "shbs_workers", payload: "session_planning" },
      { channel: "shbs_auth_revoke", payload: "*" },
    ]);
    expect(
      notificationsForModelMutation("historyRowOwnership", "deleteMany", [{}]),
    ).toEqual([
      { channel: "shbs_workers", payload: "session_planning" },
      { channel: "shbs_auth_revoke", payload: "*" },
    ]);
  });
});

function extractLatestSchedulingDirtyTriggerModels(): string[] {
  const migrationsRoot = path.resolve(process.cwd(), "prisma", "migrations");
  const migrationDirs = readdirSync(migrationsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();

  for (const dir of migrationDirs) {
    const sqlPath = path.join(migrationsRoot, dir, "migration.sql");
    let sql: string;
    try {
      sql = readFileSync(sqlPath, "utf8");
    } catch {
      continue;
    }
    const fnMatch =
      /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+(?:public\.)?scheduling_verify_maintenance_triggers\s*\(\s*\)/i.exec(
        sql,
      );
    if (!fnMatch) continue;
    const arrayMatch = /unnest\s*\(\s*ARRAY\s*\[([\s\S]*?)\]\s*\)/i.exec(
      sql.slice(fnMatch.index),
    );
    if (!arrayMatch?.[1]) continue;
    return Array.from(arrayMatch[1].matchAll(/'([A-Za-z0-9_]+)'/g)).map(
      ([, tableName]) =>
        tableName!.charAt(0).toLowerCase() + tableName!.slice(1),
    );
  }
  throw new Error(
    "Could not locate scheduling_verify_maintenance_triggers() table list in prisma/migrations",
  );
}

describe("WORKER_ROUTES scheduling_source_dirty parity (#1071)", () => {
  it("routes every table in the latest scheduling_verify_maintenance_triggers() migration to session_planning", () => {
    const triggerModels = extractLatestSchedulingDirtyTriggerModels();
    expect(triggerModels.length).toBeGreaterThanOrEqual(37);
    expect(new Set(SCHEDULING_DIRTY_SOURCE_MODELS)).toEqual(
      new Set(triggerModels),
    );

    for (const model of triggerModels) {
      expect(isNotifyTrackedModel(model), `${model} must be tracked`).toBe(
        true,
      );
      expect(
        notificationsForModelMutation(model, "update", []),
        `${model} must wake session_planning`,
      ).toContainEqual({
        channel: "shbs_workers",
        payload: "session_planning",
      });
    }
  });

  it("preserves all non-session_planning worker routes on shared models", () => {
    const sharedExpectations: ReadonlyArray<
      readonly [string, readonly string[]]
    > = [
      ["pairing", ["session_planning", "notifications", "student_deadlines"]],
      ["pairingTutee", ["session_planning", "student_deadlines"]],
      ["term", ["session_planning", "student_deadlines", "scheduled_refresh"]],
      ["sessionPlanCohort", ["session_planning", "notifications"]],
      ["programCalendarDay", ["session_planning", "notifications"]],
      ["schoolCalendarDay", ["session_planning", "notifications"]],
      ["programSettings", ["session_planning", "notifications"]],
      ["scheduledProgramRefresh", ["session_planning", "scheduled_refresh"]],
      ["tutor", ["session_planning", "student_deadlines"]],
      ["user", ["session_planning", "scheduled_refresh", "notifications"]],
      ["studentSurvey", ["session_planning", "student_deadlines"]],
      [
        "studentContinuationAssignment",
        ["session_planning", "student_deadlines"],
      ],
      ["participantConsolidation", ["session_planning", "student_deadlines"]],
      ["pairingExecutionSuccessor", ["session_planning", "student_deadlines"]],
    ];

    for (const [model, expectedWorkers] of sharedExpectations) {
      const workerPayloads = notificationsForModelMutation(model, "update", [])
        .filter((entry) => entry.channel === "shbs_workers")
        .map((entry) => entry.payload);
      expect(workerPayloads, `${model} worker routes`).toEqual(expectedWorkers);
    }
  });

  it("tracks all 7 home CMS models and emits shbs_i18n:home on writes only", () => {
    const homeModels = [
      "homeContent",
      "newsPost",
      "newsTranslation",
      "landingSection",
      "landingSectionTranslation",
      "customPage",
      "pageLayout",
    ] as const;
    for (const model of homeModels) {
      expect(isNotifyTrackedModel(model)).toBe(true);
      for (const writeMethod of [
        "create",
        "update",
        "upsert",
        "delete",
        "deleteMany",
      ]) {
        expect(notificationsForModelMutation(model, writeMethod, [{}])).toEqual([
          { channel: "shbs_i18n", payload: "home" },
        ]);
      }
      for (const readMethod of ["findMany", "findUnique", "count"]) {
        expect(notificationsForModelMutation(model, readMethod, [{}])).toEqual(
          [],
        );
      }
    }
  });
});

describe("session-planning delivery self-echo suppression (#1007)", () => {
  it("routes SessionNotice creates, upserts, and clean retries to session_planning_delivery while suppressing lifecycle self-echoes", () => {
    for (const method of [
      "create",
      "createMany",
      "createManyAndReturn",
      "upsert",
    ]) {
      expect(
        notificationsForModelMutation("sessionNotice", method, [
          { data: { event: "proposed" } },
        ]),
      ).toEqual([
        { channel: "shbs_schedule", payload: "sessionNotice" },
        { channel: "shbs_workers", payload: "session_planning_delivery" },
      ]);
    }

    // Manual retry requeues a row to PENDING with lastError: null -> wakes delivery only.
    expect(
      notificationsForModelMutation("sessionNotice", "update", [
        {
          where: { id: "notice-1" },
          data: {
            recipientEmail: "user@example.test",
            status: "PENDING",
            attempts: 0,
            availableAt: new Date("2026-10-29T04:00:00Z"),
            leaseUntil: null,
            attemptId: null,
            completedAt: null,
            lastError: null,
          },
        },
      ]),
    ).toEqual([
      { channel: "shbs_schedule", payload: "sessionNotice" },
      { channel: "shbs_workers", payload: "session_planning_delivery" },
    ]);

    // Worker delivery-lifecycle transitions retain shbs_schedule UI updates without waking workers.
    const lifecyclePayloads: Array<Record<string, unknown>> = [
      { status: "SENDING", attemptId: "att-1", attempts: { increment: 1 } },
      { status: "SENT", acceptedAt: new Date(), completedAt: new Date(), leaseUntil: null, lastError: null },
      { status: "FAILED", completedAt: new Date(), leaseUntil: null, lastError: "failed" },
      { status: "BLOCKED", completedAt: new Date(), leaseUntil: null, lastError: "missing owner" },
      { status: "CANCELLED", completedAt: new Date(), leaseUntil: null },
      { status: "PENDING", leaseUntil: null, availableAt: new Date(), lastError: "failed" },
      { leaseUntil: null },
      { leaseUntil: null, availableAt: new Date(), lastError: "unavailable" },
    ];
    for (const data of lifecyclePayloads) {
      expect(
        notificationsForModelMutation("sessionNotice", "update", [
          { where: { id: "notice-1" }, data },
        ]),
      ).toEqual([{ channel: "shbs_schedule", payload: "sessionNotice" }]);
    }
    expect(
      notificationsForModelMutation("sessionNotice", "updateMany", [
        { where: { status: "PENDING" }, data: { leaseUntil: null, availableAt: new Date(), lastError: "unavailable" } },
      ]),
    ).toEqual([{ channel: "shbs_schedule", payload: "sessionNotice" }]);

    // Missing/non-plain update args fail safe by waking delivery.
    expect(
      notificationsForModelMutation("sessionNotice", "update", []),
    ).toEqual([
      { channel: "shbs_schedule", payload: "sessionNotice" },
      { channel: "shbs_workers", payload: "session_planning_delivery" },
    ]);
  });

  it("suppresses worker self-echo on SessionPlanningResponse delivery-only stamps while keeping decision wakes", () => {
    for (const data of [
      { deliveredAt: new Date("2026-10-29T04:00:00Z"), deadline: new Date("2026-10-30T04:00:00Z") },
      { deliveredAt: new Date("2026-10-29T04:00:00Z"), deadline: null },
      { deadline: null },
    ]) {
      expect(
        notificationsForModelMutation("sessionPlanningResponse", "update", [
          { where: { id: "resp-1" }, data },
        ]),
      ).toEqual([{ channel: "shbs_schedule", payload: "sessionPlanningResponse" }]);
    }

    for (const data of [
      { state: "ACCEPTED", acceptedBy: "EXPLICIT", respondedAt: new Date() },
      { state: "REJECTED", respondedAt: new Date() },
      { state: "PENDING", acceptedBy: null, respondedAt: null, deadline: null },
    ]) {
      expect(
        notificationsForModelMutation("sessionPlanningResponse", "update", [
          { where: { id: "resp-1" }, data },
        ]),
      ).toEqual([
        { channel: "shbs_schedule", payload: "sessionPlanningResponse" },
        { channel: "shbs_workers", payload: "session_planning" },
      ]);
    }

    // Empty args still satisfy #1071 dirty-source parity.
    expect(
      notificationsForModelMutation("sessionPlanningResponse", "update", []),
    ).toEqual([
      { channel: "shbs_schedule", payload: "sessionPlanningResponse" },
      { channel: "shbs_workers", payload: "session_planning" },
    ]);
  });
});

function extractSchedulePollFingerprintModels(): string[] {
  const fingerprintPath = path.resolve(
    process.cwd(),
    "src",
    "server",
    "session-planning",
    "poll-fingerprint.ts",
  );
  const source = readFileSync(fingerprintPath, "utf8");
  const models = new Set<string>();
  for (const match of source.matchAll(
    /(?:FROM|JOIN)\s+"([A-Z][A-Za-z0-9_]*)"/g,
  )) {
    const tableName = match[1]!;
    models.add(tableName.charAt(0).toLowerCase() + tableName.slice(1));
  }
  return [...models].sort();
}

describe("SCHEDULE_MODELS realtime coverage (#1448)", () => {
  it("routes all SessionTuteeExcuse write methods to shbs_schedule only and ignores reads", () => {
    expect(SCHEDULE_MODELS.has("sessionTuteeExcuse")).toBe(true);
    expect(isNotifyTrackedModel("sessionTuteeExcuse")).toBe(true);

    for (const writeMethod of WRITE_METHODS) {
      expect(
        notificationsForModelMutation("sessionTuteeExcuse", writeMethod, [{}]),
        `sessionTuteeExcuse.${writeMethod} must notify shbs_schedule`,
      ).toEqual([{ channel: "shbs_schedule", payload: "sessionTuteeExcuse" }]);
    }

    for (const readMethod of [
      "findUnique",
      "findFirst",
      "findMany",
      "count",
      "aggregate",
      "groupBy",
    ]) {
      expect(
        notificationsForModelMutation("sessionTuteeExcuse", readMethod, [{}]),
      ).toEqual([]);
    }
  });

  it("includes every schedule-domain model hashed by poll-fingerprint.ts in SCHEDULE_MODELS", () => {
    // Account/revocation models are intentionally excluded from shbs_schedule to
    // avoid broadcasting login/profile churn; they route via shbs_auth_revoke/shbs_workers.
    const authOnlyModels = new Set(["user", "retiredHistoryOwnership"]);
    const fingerprintModels = extractSchedulePollFingerprintModels();
    expect(fingerprintModels).toContain("sessionTuteeExcuse");

    for (const model of fingerprintModels) {
      if (authOnlyModels.has(model)) continue;
      expect(
        SCHEDULE_MODELS.has(model),
        `poll-fingerprint model ${model} must be in SCHEDULE_MODELS`,
      ).toBe(true);
      expect(isNotifyTrackedModel(model)).toBe(true);
      expect(
        notificationsForModelMutation(model, "update", [{}]),
        `poll-fingerprint model ${model} must notify shbs_schedule on write`,
      ).toContainEqual({ channel: "shbs_schedule", payload: model });
    }
  });
});

describe("EmailDelivery and SessionPlanningRequest self-echo suppression (F4-01, F4-02)", () => {
  it("wakes notifications on EmailDelivery creates/upserts and clean requeues while suppressing lifecycle self-echoes (F4-01)", () => {
    for (const method of [
      "create",
      "createMany",
      "createManyAndReturn",
      "upsert",
    ]) {
      expect(
        notificationsForModelMutation("emailDelivery", method, [
          { data: { category: "info", event: "program_update" } },
        ]),
      ).toEqual([{ channel: "shbs_workers", payload: "notifications" }]);
    }

    // Explicit manual/admin requeues and settings unblocks wake notifications.
    const cleanRequeuePayloads: Array<Record<string, unknown>> = [
      {
        status: "PENDING",
        attempts: 0,
        availableAt: new Date("2026-10-29T04:00:00Z"),
        completedAt: null,
        leaseUntil: null,
        attemptId: null,
        attemptStartedAt: null,
        lastError: null,
      },
      {
        status: "PENDING",
        completedAt: null,
        leaseUntil: null,
        lastError: null,
      },
      {
        status: "PENDING",
        leaseUntil: null,
      },
    ];
    for (const method of ["update", "updateMany", "updateManyAndReturn"]) {
      for (const data of cleanRequeuePayloads) {
        expect(
          notificationsForModelMutation("emailDelivery", method, [
            { where: { id: "del-1" }, data },
          ]),
        ).toEqual([{ channel: "shbs_workers", payload: "notifications" }]);
      }
    }

    // Worker lifecycle transitions, backoff deferrals, lease releases, link-open stamps, and deletes emit no wake.
    const lifecyclePayloads: Array<Record<string, unknown>> = [
      { status: "SENDING", attemptId: "att-1", attempts: { increment: 1 } },
      { status: "SENT", completedAt: new Date(), leaseUntil: null, lastError: null },
      { status: "SKIPPED", completedAt: new Date(), leaseUntil: null },
      { status: "FAILED", completedAt: new Date(), leaseUntil: null, lastError: "failed" },
      { status: "BLOCKED", completedAt: new Date(), leaseUntil: null, lastError: "EMAIL_OFF" },
      { status: "SUPERSEDED", completedAt: new Date(), leaseUntil: null },
      { status: "CANCELLED", completedAt: new Date(), leaseUntil: null },
      { status: "UNCERTAIN", leaseUntil: null, lastError: "uncertain" },
      {
        status: "PENDING",
        attempts: 1,
        leaseUntil: null,
        availableAt: new Date("2026-10-29T04:02:00Z"),
        lastError: "Email delivery failed; check the configured transport.",
      },
      {
        status: "PENDING",
        leaseUntil: null,
        availableAt: new Date("2026-10-29T04:01:00Z"),
      },
      { leaseUntil: null },
      { leaseUntil: null, availableAt: new Date("2026-10-29T04:01:00Z") },
      { schoolHoursLinkOpenedAt: new Date("2026-10-29T04:00:00Z") },
    ];
    for (const method of ["update", "updateMany", "updateManyAndReturn"]) {
      for (const data of lifecyclePayloads) {
        expect(
          notificationsForModelMutation("emailDelivery", method, [
            { where: { id: "del-1" }, data },
          ]),
        ).toEqual([]);
      }
    }
    for (const method of ["delete", "deleteMany"]) {
      expect(
        notificationsForModelMutation("emailDelivery", method, [
          { where: { id: "del-1" } },
        ]),
      ).toEqual([]);
    }

    // Missing/non-plain update args fail safe by waking notifications.
    expect(
      notificationsForModelMutation("emailDelivery", "update", []),
    ).toEqual([{ channel: "shbs_workers", payload: "notifications" }]);
    expect(
      notificationsForModelMutation("emailDelivery", "update", [
        { where: { id: "del-1" }, data: new Date() },
      ]),
    ).toEqual([{ channel: "shbs_workers", payload: "notifications" }]);
  });

  it("suppresses both shbs_schedule and shbs_workers:session_planning on updatedAt-only SessionPlanningRequest fairness touches while keeping real updates (F4-02)", () => {
    for (const method of ["update", "updateMany", "updateManyAndReturn"]) {
      expect(
        notificationsForModelMutation("sessionPlanningRequest", method, [
          {
            where: { id: "req-1" },
            data: { updatedAt: new Date("2026-10-29T04:00:01Z") },
          },
        ]),
      ).toEqual([]);

      expect(
        notificationsForModelMutation("sessionPlanningRequest", method, [
          {
            where: { id: "req-1" },
            data: {
              updatedAt: new Date("2026-10-29T04:00:01Z"),
              status: undefined,
            },
          },
        ]),
      ).toEqual([]);

      for (const realData of [
        { status: "EXPIRED", version: { increment: 1 } },
        { status: "ACCEPTED", updatedAt: new Date("2026-10-29T04:00:01Z") },
        { currentOfferId: "offer-2", version: { increment: 1 } },
        { version: { increment: 1 } },
        {},
      ]) {
        expect(
          notificationsForModelMutation("sessionPlanningRequest", method, [
            { where: { id: "req-1" }, data: realData },
          ]),
        ).toEqual([
          { channel: "shbs_schedule", payload: "sessionPlanningRequest" },
          { channel: "shbs_workers", payload: "session_planning" },
        ]);
      }
    }

    for (const method of ["create", "upsert", "delete", "deleteMany"]) {
      expect(
        notificationsForModelMutation("sessionPlanningRequest", method, [
          { data: { updatedAt: new Date("2026-10-29T04:00:01Z") } },
        ]),
      ).toEqual([
        { channel: "shbs_schedule", payload: "sessionPlanningRequest" },
        { channel: "shbs_workers", payload: "session_planning" },
      ]);
    }

    // Empty args still preserve #1071 dirty-source parity.
    expect(
      notificationsForModelMutation("sessionPlanningRequest", "update", []),
    ).toEqual([
      { channel: "shbs_schedule", payload: "sessionPlanningRequest" },
      { channel: "shbs_workers", payload: "session_planning" },
    ]);
  });
});
