import type { Session } from "next-auth";
import { describe, expect, it, vi } from "vitest";
import type { db as database } from "~/server/db";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
// This read-contract suite never opens or resets an operator's database.
vi.mock("~/server/db", () => ({ db: {} }));
import { createCaller } from "~/server/api/root";
import { AUDIT_LOG_SUMMARY_SELECT } from "~/server/audit/record";

const entry = {
  id: "audit-entry",
  userId: "former-account",
  userName: "Historical Actor",
  createdAt: new Date("2026-10-08T12:34:56.789Z"),
  kind: "ACTION",
  operation: "program.setProfilePolicy",
  entity: "ProgramSettings",
  entityId: "program",
  action: "Changed name display and grade settings",
  approvalId: "historical-approval",
  details: {
    before: { usePreferredNames: false, offeredGrades: [10, 11] },
    after: { usePreferredNames: true, offeredGrades: [10, 11, 12] },
  },
  undone: true,
  undoneAt: new Date("2026-10-09T01:02:03.456Z"),
};

function fixture(role: Session["role"] = "ADMIN") {
  const account = {
    id: "reader",
    historyAccessRevision: 7,
    recoveryVoidedAt: null,
    role,
    name: "Current Reader",
    username: "reader",
    tutorId: null,
    suspendedAt: null as Date | null,
    mergedIntoId: null as string | null,
    schoolDeparture: null as {
      reason: string;
      observerRevoked: boolean;
      tutorDerived: boolean;
    } | null,
  };
  const stored = {
    ...entry,
    undoData: { kind: "private-executable-instruction" },
    futurePrivateField: "Not part of the read contract",
  };
  const mock = {
    user: {
      findUnique: vi
        .fn()
        .mockImplementation(
          (): Promise<typeof account | null> => Promise.resolve({
            ...account,
            schoolDeparture: account.schoolDeparture ? { ...account.schoolDeparture } : null,
          }),
        ),
      findMany: vi.fn().mockResolvedValue([]),
    },
    auditLog: {
      // Model Prisma's projection, so accidentally selecting a full row is visible.
      findUnique: vi
        .fn()
        .mockImplementation(
          async (args: {
            select?: Record<string, boolean>;
          }): Promise<Record<string, unknown> | null> =>
            args.select
              ? Object.fromEntries(
                  Object.entries(stored).filter(([key]) => args.select?.[key]),
                )
              : stored,
        ),
      findMany: vi
        .fn()
        .mockImplementation(
          async (args: {
            select?: Record<string, boolean>;
          }): Promise<Record<string, unknown>[]> => {
            const row = args.select
              ? Object.fromEntries(
                  Object.entries(stored).filter(([key]) => args.select?.[key]),
                )
              : stored;
            return [row];
          },
        ),
    },
  };
  const context = {
    db: mock as unknown as typeof database,
    headers: new Headers(),
    session: {
      user: { id: "reader", name: "Session Reader" },
      role,
      tutorId: null,
      historyAccessRevision: account.historyAccessRevision,
      expires: "2099-01-01",
    } as Session | null,
  };
  return { account, mock, context, caller: createCaller(context) };
}

describe("audit event detail read boundary", () => {
  it.each<Session["role"]>(["HEAD", "ADMIN", "COORDINATOR"])(
    "returns exact stored evidence to current %s without executable undo data",
    async (role) => {
      const { caller, mock } = fixture(role);
      const result = await caller.admin.auditLogDetail({ id: entry.id });
      expect(result).toEqual(entry);
      expect(result).not.toHaveProperty("undoData");
      expect(result).not.toHaveProperty("futurePrivateField");
      expect(mock.auditLog.findUnique).toHaveBeenCalledWith({
        where: { id: entry.id },
        select: Object.fromEntries(
          Object.keys(entry).map((key) => [key, true]),
        ),
      });
      // Only the reader is fetched: renamed/deleted actors and targets cannot
      // silently replace the immutable actor or before/after snapshots.
      // Preauthorization and final generation validation both read only this reader.
      expect(mock.user.findUnique).toHaveBeenCalledTimes(2);
      expect(mock.user.findUnique).toHaveBeenNthCalledWith(1,
        expect.objectContaining({ where: { id: "reader" } }),
      );
      expect(mock.user.findUnique).toHaveBeenNthCalledWith(2, {
        where: { id: "reader" },
        select: { historyAccessRevision: true, mergedIntoId: true, recoveryVoidedAt: true },
      });
    },
  );

  it.each<Session["role"]>(["VIEWER", "TUTOR", "STUDENT", "CREW"])(
    "denies %s before reading private evidence, even with a stale admin session",
    async (role) => {
      const { caller, account, mock } = fixture("ADMIN");
      account.role = role;
      await expect(
        caller.admin.auditLogDetail({ id: entry.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(mock.auditLog.findUnique).not.toHaveBeenCalled();
    },
  );

  it.each<Session["role"]>(["TUTOR", "STUDENT"])(
    "denies a departed %s observer who may read management summaries",
    async (role) => {
      const { caller, account, mock } = fixture(role);
      account.schoolDeparture = {
        reason: "GRADUATED",
        observerRevoked: false,
        tutorDerived: false,
      };
      await expect(
        caller.admin.auditLogDetail({ id: entry.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(mock.auditLog.findUnique).not.toHaveBeenCalled();
    },
  );

  it("honors a current staff promotion instead of a stale viewer role", async () => {
    const { caller, account } = fixture("VIEWER");
    account.role = "ADMIN";
    await expect(
      caller.admin.auditLogDetail({ id: entry.id }),
    ).resolves.toEqual(entry);
  });

  it.each(["suspended", "deleted", "merged", "signed out"] as const)(
    "denies a %s account before fetching evidence",
    async (state) => {
      const { account, mock, context } = fixture();
      if (state === "suspended") account.suspendedAt = new Date();
      if (state === "deleted") mock.user.findUnique.mockResolvedValue(null);
      if (state === "merged") account.mergedIntoId = "survivor";
      if (state === "signed out") context.session = null;
      await expect(
        createCaller(context).admin.auditLogDetail({ id: entry.id }),
      ).rejects.toMatchObject({
        code: state === "suspended" ? "FORBIDDEN" : "UNAUTHORIZED",
      });
      expect(mock.auditLog.findUnique).not.toHaveBeenCalled();
    },
  );

  it("returns NOT_FOUND for a missing event", async () => {
    const { caller, mock } = fixture();
    mock.auditLog.findUnique.mockResolvedValue(null);
    await expect(
      caller.admin.auditLogDetail({ id: "missing" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("preserves unavailable evidence on legacy and generic events", async () => {
    const { caller, mock } = fixture();
    const legacy = {
      ...entry,
      userId: null,
      userName: null,
      operation: null,
      entityId: null,
      approvalId: null,
      details: null,
      undone: false,
      undoneAt: null,
    };
    mock.auditLog.findUnique.mockResolvedValue(legacy);
    await expect(
      caller.admin.auditLogDetail({ id: entry.id }),
    ).resolves.toEqual(legacy);
  });

  it("rejects an empty event identifier without reading the audit table", async () => {
    const { caller, mock } = fixture();
    await expect(caller.admin.auditLogDetail({ id: "" })).rejects.toMatchObject(
      { code: "BAD_REQUEST" },
    );
    expect(mock.auditLog.findUnique).not.toHaveBeenCalled();
  });
});

describe("auditLog projection and messaging supervision gating (#1167)", () => {
  const supervisionEntries = [
    {
      label: "messaging.review",
      row: {
        ...entry,
        id: "sup-review",
        operation: "messaging.review",
        entity: "Message",
        action: "Audited private message review",
        details: { reason: "PRIVATE_SUPERVISION_REASON_REVIEW" },
      },
    },
    {
      label: "messaging.moderate",
      row: {
        ...entry,
        id: "sup-moderate",
        operation: "messaging.moderate",
        entity: "DirectMessage",
        action: "HIDE",
        details: { reason: "PRIVATE_SUPERVISION_REASON_MODERATE", hidden: true },
      },
    },
    {
      label: "messaging.restrict",
      row: {
        ...entry,
        id: "sup-restrict",
        operation: "messaging.restrict",
        entity: "MessageRestriction",
        action: "RESTRICT",
        details: { reason: "PRIVATE_SUPERVISION_REASON_RESTRICT", restricted: true },
      },
    },
    {
      label: "messaging.setPermission",
      row: {
        ...entry,
        id: "sup-permission",
        operation: "messaging.setPermission",
        entity: "MessagePermission",
        action: "Set Permission",
        details: { reason: "PRIVATE_SUPERVISION_REASON_PERMISSION", after: { allow: false } },
      },
    },
    {
      label: "messaging.send",
      row: {
        ...entry,
        id: "sup-send",
        operation: "messaging.send",
        entity: "messaging",
        action: "Send message",
        details: { recipientId: "student-1" },
      },
    },
    {
      label: "messaging.markRead",
      row: {
        ...entry,
        id: "sup-mark-read",
        operation: "messaging.markRead",
        entity: "messaging",
        action: "Mark read",
        details: { conversationId: "conv-1" },
      },
    },
    {
      label: "automatic MessageModeration change envelope",
      row: {
        ...entry,
        id: "sup-auto",
        operation: "messaging.moderate",
        entity: "messaging",
        action: "Moderate message",
        details: {
          evidenceVersion: 1,
          changes: [
            {
              entity: "MessageModeration",
              write: "create",
              before: [],
              after: [{ id: "mod-1", reason: "PRIVATE_MODERATION_REASON" }],
            },
          ],
        },
      },
    },
    {
      label: "compound envelope referencing MessageModeration",
      row: {
        ...entry,
        id: "sup-compound",
        operation: "approval.decide",
        entity: "ApprovalRequest",
        action: "Applied decision",
        details: {
          evidenceVersion: 1,
          changes: [
            {
              entity: "MessageModeration",
              write: "create",
              before: [],
              after: [{ id: "mod-2", reason: "PRIVATE_COMPOUND_REASON" }],
            },
          ],
        },
      },
    },
  ];

  it.each<Session["role"]>(["HEAD", "ADMIN", "COORDINATOR"])(
    "omits undoData and bulk details from admin.auditLog for %s",
    async (role) => {
      const { caller, mock } = fixture(role);
      const rows = await caller.admin.auditLog({});
      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toHaveProperty("undoData");
      expect(rows[0]).not.toHaveProperty("details");
      expect(rows[0]).not.toHaveProperty("futurePrivateField");
      const queryArgs = mock.auditLog.findMany.mock.calls[0]?.[0] as {
        select?: Record<string, boolean>;
      };
      expect(queryArgs.select).toBeDefined();
      expect(queryArgs.select).not.toHaveProperty("undoData");
      expect(queryArgs.select).not.toHaveProperty("details");
    },
  );

  it.each(supervisionEntries)(
    "denies COORDINATOR access to $label in admin.auditLogDetail while preserving ADMIN/HEAD access",
    async ({ row }) => {
      const coordinator = fixture("COORDINATOR");
      coordinator.mock.auditLog.findUnique.mockResolvedValueOnce(row);
      await expect(
        coordinator.caller.admin.auditLogDetail({ id: row.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      for (const role of ["ADMIN", "HEAD"] as const) {
        const supervisor = fixture(role);
        supervisor.mock.auditLog.findUnique.mockResolvedValueOnce(row);
        await expect(
          supervisor.caller.admin.auditLogDetail({ id: row.id }),
        ).resolves.toEqual(row);
      }
    },
  );

  it("excludes messaging supervision rows from admin.auditLog for COORDINATOR, VIEWER, and departed TUTOR observers with NULL-safe filtering", async () => {
    const supRows = supervisionEntries.slice(0, 7).map((item) => item.row);
    const normalRow = { ...entry, id: "normal-legacy", operation: null };

    for (const scenario of [
      { role: "COORDINATOR" as const, departed: false },
      { role: "VIEWER" as const, departed: false },
      { role: "TUTOR" as const, departed: true },
    ]) {
      const f = fixture(scenario.role);
      if (scenario.departed) {
        f.account.schoolDeparture = {
          reason: "GRADUATED",
          observerRevoked: false,
          tutorDerived: false,
        };
      }
      f.mock.auditLog.findMany.mockResolvedValueOnce([...supRows, normalRow]);
      const result = await f.caller.admin.auditLog({});
      expect(result.map((r) => r.id)).toEqual(["normal-legacy"]);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_SUPERVISION");
      const queryArgs = f.mock.auditLog.findMany.mock.calls[0]?.[0] as {
        where: { AND?: unknown[] };
      };
      // Verify NULL-safe operation exclusion so legacy operation=NULL rows survive in SQL.
      expect(queryArgs.where.AND).toEqual(
        expect.arrayContaining([
          {
            OR: [
              { operation: null },
              {
                AND: [
                  {
                    operation: {
                      notIn: [
                        "messaging.review",
                        "messaging.moderate",
                        "messaging.restrict",
                        "messaging.setPermission",
                        "messaging.send",
                        "messaging.markRead",
                      ],
                    },
                  },
                  { NOT: { operation: { startsWith: "messaging." } } },
                ],
              },
            ],
          },
          {
            entity: {
              notIn: [
                "MessageModeration",
                "DirectMessage",
                "Message",
                "MessageRestriction",
                "MessagePermission",
                "messaging",
              ],
            },
          },
        ]),
      );
    }

    // Active ADMIN and HEAD continue to see supervision summary rows (still without details/undoData).
    for (const role of ["ADMIN", "HEAD"] as const) {
      const f = fixture(role);
      f.mock.auditLog.findMany.mockImplementationOnce(
        async (args: { select?: Record<string, boolean> }) =>
          [...supRows, normalRow].map((item) =>
            args.select
              ? Object.fromEntries(
                  Object.entries(item).filter(([key]) => args.select?.[key]),
                )
              : item,
          ),
      );
      const result = await f.caller.admin.auditLog({});
      expect(result).toHaveLength(supRows.length + 1);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_SUPERVISION");
    }
  });

  it("scopes admin.auditFilterOptions to hide supervision operations, entities, and actors from COORDINATOR/VIEWER while preserving ADMIN/HEAD access", async () => {
    for (const role of ["COORDINATOR", "VIEWER"] as const) {
      const f = fixture(role);
      f.mock.auditLog.findMany
        .mockResolvedValueOnce([{ userId: "staff-1", userName: "Staff One" }])
        .mockResolvedValueOnce([
          { operation: "admin.updateTutor" },
          { operation: "messaging.review" },
          { operation: "messaging.moderate" },
          { operation: "messaging.restrict" },
          { operation: "messaging.setPermission" },
          { operation: "messaging.send" },
          { operation: "messaging.markRead" },
        ])
        .mockResolvedValueOnce([
          { entity: "Tutor" },
          { entity: "MessageModeration" },
          { entity: "DirectMessage" },
          { entity: "Message" },
          { entity: "MessageRestriction" },
          { entity: "MessagePermission" },
          { entity: "messaging" },
        ]);
      const options = await f.caller.admin.auditFilterOptions();
      expect(options.operations).toEqual(["admin.updateTutor"]);
      expect(options.entities).toEqual(["Tutor"]);
      // All three AuditLog queries must apply the NULL-safe non-supervision scope.
      expect(f.mock.auditLog.findMany).toHaveBeenCalledTimes(3);
      for (const [queryArgs] of f.mock.auditLog.findMany.mock.calls as Array<
        [{ where?: { AND?: unknown[] } }]
      >) {
        expect(queryArgs.where?.AND).toEqual(
          expect.arrayContaining([
            {
              OR: [
                { operation: null },
                {
                  AND: [
                    {
                      operation: {
                        notIn: [
                          "messaging.review",
                          "messaging.moderate",
                          "messaging.restrict",
                          "messaging.setPermission",
                          "messaging.send",
                          "messaging.markRead",
                        ],
                      },
                    },
                    { NOT: { operation: { startsWith: "messaging." } } },
                  ],
                },
              ],
            },
            {
              entity: {
                notIn: [
                  "MessageModeration",
                  "DirectMessage",
                  "Message",
                  "MessageRestriction",
                  "MessagePermission",
                  "messaging",
                ],
              },
            },
          ]),
        );
      }
    }

    for (const role of ["ADMIN", "HEAD"] as const) {
      const f = fixture(role);
      f.mock.auditLog.findMany
        .mockResolvedValueOnce([{ userId: "sup-1", userName: "Supervisor" }])
        .mockResolvedValueOnce([
          { operation: "admin.updateTutor" },
          { operation: "messaging.review" },
        ])
        .mockResolvedValueOnce([
          { entity: "Tutor" },
          { entity: "MessageModeration" },
        ]);
      const options = await f.caller.admin.auditFilterOptions();
      expect(options.operations).toEqual([
        "admin.updateTutor",
        "messaging.review",
      ]);
      expect(options.entities).toEqual(["Tutor", "MessageModeration"]);
    }
  });

  it("projects admin.auditLogPage without undoData/details and excludes supervision rows for Coordinators", async () => {
    const coord = fixture("COORDINATOR");
    const summaryBase = {
      id: entry.id,
      userId: entry.userId,
      userName: entry.userName,
      createdAt: entry.createdAt,
      kind: entry.kind,
      operation: entry.operation,
      entity: entry.entity,
      entityId: entry.entityId,
      action: entry.action,
      approvalId: entry.approvalId,
      undone: entry.undone,
      undoneAt: entry.undoneAt,
    };
    coord.mock.auditLog.findMany.mockResolvedValue([
      {
        ...summaryBase,
        id: "normal-row",
        operation: "admin.updateTutor",
        entity: "Tutor",
      },
      {
        ...summaryBase,
        id: "sup-row",
        operation: "messaging.moderate",
        entity: "MessageModeration",
      },
    ]);
    const page = await coord.caller.admin.auditLogPage({});
    const [queryArgs] = coord.mock.auditLog.findMany.mock.calls[0] as [
      { take?: number; select?: unknown; where?: { AND?: unknown[] } },
    ];
    expect(queryArgs.take).toBe(101);
    expect(queryArgs.select).toEqual(AUDIT_LOG_SUMMARY_SELECT);
    expect(queryArgs.where?.AND).toEqual(
      expect.arrayContaining([
        {
          OR: [
            { operation: null },
            {
              AND: [
                {
                  operation: {
                    notIn: [
                      "messaging.review",
                      "messaging.moderate",
                      "messaging.restrict",
                      "messaging.setPermission",
                      "messaging.send",
                      "messaging.markRead",
                    ],
                  },
                },
                { NOT: { operation: { startsWith: "messaging." } } },
              ],
            },
          ],
        },
        {
          entity: {
            notIn: [
              "MessageModeration",
              "DirectMessage",
              "Message",
              "MessageRestriction",
              "MessagePermission",
              "messaging",
            ],
          },
        },
      ]),
    );
    expect(page.entries.map((row) => row.id)).toEqual(["normal-row"]);
    expect(page.hasMore).toBe(false);
    expect("undoData" in page.entries[0]!).toBe(false);
    expect("details" in page.entries[0]!).toBe(false);
  });
});
