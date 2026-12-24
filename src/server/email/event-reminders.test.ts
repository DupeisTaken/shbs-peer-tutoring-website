import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import {
  MEETING_EXCUSE_CUTOFF_MS,
  canExcusePersonalMeeting,
} from "~/lib/personal-schedule";
import { readCurrentSessionReminderCohort } from "~/server/session-planning";
import {
  REMINDER_LATE_MS,
  queueEventReminders,
  reminderIsDue,
  reminderKey,
  validateEventReminder,
} from "./event-reminders";

vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/session-planning", () => ({
  readCurrentSessionReminderCohort: vi.fn(async () => null),
}));

const readCurrentSessionReminderCohortMock = vi.mocked(
  readCurrentSessionReminderCohort,
);

beforeEach(() => {
  readCurrentSessionReminderCohortMock.mockReset();
  readCurrentSessionReminderCohortMock.mockResolvedValue(null);
});

const start = new Date("2026-10-28T07:30:00.000Z");
const hourBefore = new Date(start.getTime() - 3_600_000);
type Delivery = {
  destination: string;
  userId: string;
  recipient: string;
  event: string;
  context: Record<string, unknown>;
  reminderKey: string;
  status: string;
  leaseUntil: Date | null;
  attemptStartedAt: Date | null;
};

function fixture(kind: "meeting" | "interview" | "tutoring" = "meeting") {
  const settings = {
    emailNotificationsEnabled: true,
    notificationLocks: {} as Record<string, { emailLocked: boolean }>,
    timeZone: "Asia/Shanghai",
  };
  const features: {
    key: string;
    enabled: boolean;
    pendingEnabled: boolean | null;
  }[] = [];
  const user = {
    id: "user",
    email: "recipient@example.test",
    emailEventReminders: true,
    emailSecondaryRecipients: false,
    role: "TUTOR",
    suspendedAt: null,
    mergedIntoId: null,
    schoolDeparture: null,
    tutorAccessRevoked: false,
    tutorId: "tutor" as string | null,
    tutor: { status: "ACTIVE", englishName: "Alice Tutor" } as {
      status: string;
      englishName: string;
    } | null,
    studentId: null as string | null,
    tuteeMember: false,
    emails: [
      { email: "recipient@example.test", verifiedAt: new Date() },
      { email: "secondary@example.test", verifiedAt: new Date() },
    ],
  };
  const meeting = { id: "meeting", title: "Team meeting", date: start };
  const interview = {
    id: "interview",
    name: "Alex Applicant",
    status: "INTERVIEW",
    interviewAt: start,
    invalidatedAt: null as Date | null,
    interviewCompletedAt: null as Date | null,
    requestedTutorId: "applicant",
    interviewers: [{ tutorId: "tutor" }],
  };
  const pairing = {
    id: "pairing",
    groupId: null as string | null,
    subject: "Mathematics",
    scheduleConfirmed: true,
    scheduleEffectiveFrom: null as string | null,
    tutorId: "tutor",
    tutor: { status: "ACTIVE", englishName: "Alice Tutor" },
    termId: "term",
    term: {
      active: true,
      startDate: null as Date | null,
      endDate: null as Date | null,
    },
    dayOfWeek: 3,
    startMin: 930,
    endMin: 990,
    roomId: "room",
    room: { name: "Room A" },
    tutees: [
      {
        tuteeId: "student",
        tutee: {
          id: "student",
          englishName: "Emma Tutee",
          status: "ACTIVE",
          user: { id: "student-user" } as { id: string } | null,
        },
      },
    ],
  };
  const rows = new Map<string, Delivery>();
  const successors: { sourcePairingId: string; targetPairingId: string }[] = [];
  const publishedPairingIds: string[] = [];
  const refreshSchedules: {
    sourceTermId: string;
    state: string;
    executeAt: Date;
    version: number;
    updatedAt: Date;
  }[] = [];
  const excuses: { cohortId: string; tuteeId: string; status: string }[] = [];
  const participantExecutions: { participantId: string; tuteeId: string }[] = [];
  const planParticipants: { id: string; tuteeId: string }[] = [];
  const policyAcceptances: {
    id: string;
    userId: string;
    slug: string;
    acceptedAt: Date;
  }[] = [];
  const retiredHistoryOwnerships: {
    readerUserId: string;
    sourceUserId: string;
    state: string;
  }[] = [];
  const extraUsers: Array<{
    id: string;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
  }> = [];
  const findKnownUser = (id: string) =>
    id === user.id
      ? {
          id: user.id,
          mergedIntoId: user.mergedIntoId,
          recoveryVoidedAt: null as Date | null,
        }
      : (extraUsers.find((row) => row.id === id) ?? null);
  const state = {
    sourceExists: true,
    eligible: true,
    holiday: false,
    noTutoring: false,
    absent: false,
  };
  const client = {
    programFeature: { findMany: vi.fn(async () => features) },
    programSettings: { findUnique: vi.fn(async () => settings) },
    scheduledProgramRefresh: {
      findMany: vi.fn(async () => refreshSchedules),
    },
    room: {
      findUnique: vi.fn(async () => ({ name: "Room A" })),
    },
    user: {
      findMany: vi.fn(async (args?: { where?: { id?: { in?: string[] }; mergedIntoId?: { not?: null }; recoveryVoidedAt?: null } }) => {
        if (args?.where?.id?.in && args.where.mergedIntoId?.not === null) {
          return args.where.id.in
            .map((id) => findKnownUser(id))
            .filter(
              (row): row is NonNullable<typeof row> =>
                !!row && row.mergedIntoId !== null && row.recoveryVoidedAt === null,
            )
            .map((row) => ({ id: row.id }));
        }
        return state.eligible ? [user] : [];
      }),
      findFirst: vi.fn(async () => (state.eligible ? user : null)),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        findKnownUser(where.id),
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = findKnownUser(where.id);
        if (!found) throw new Error(`User not found: ${where.id}`);
        return found;
      }),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(
        async (args?: { where?: { readerUserId?: string; state?: string } }) =>
          retiredHistoryOwnerships.filter(
            (row) =>
              (!args?.where?.readerUserId ||
                row.readerUserId === args.where.readerUserId) &&
              (!args?.where?.state || row.state === args.where.state),
          ),
      ),
    },
    policyAcceptance: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { userId: { in: string[] }; slug: string };
        }) =>
          policyAcceptances
            .filter(
              (row) =>
                where.userId.in.includes(row.userId) && row.slug === where.slug,
            )
            .sort((a, b) => b.acceptedAt.getTime() - a.acceptedAt.getTime())[0] ??
          null,
      ),
    },
    tutorMeeting: {
      findMany: vi.fn(async () => (kind === "meeting" ? [meeting] : [])),
      findUnique: vi.fn(async () => (state.sourceExists ? meeting : null)),
    },
    tutorApplication: {
      findMany: vi.fn(async () => (kind === "interview" ? [interview] : [])),
      findUnique: vi.fn(async () => (state.sourceExists ? interview : null)),
    },
    pairing: {
      findMany: vi.fn(
        async (args: {
          include?: unknown;
          where: {
            dayOfWeek?: number;
            id?: string | { in?: string[]; notIn?: string[] };
            AND?: { id?: string | { notIn?: string[] } }[];
          };
        }) =>
          kind !== "tutoring" ||
          !state.sourceExists ||
          (typeof args.where.id === "object" &&
            args.where.id.notIn?.includes(pairing.id)) ||
          args.where.AND?.some(
            (clause) =>
              typeof clause.id === "object" &&
              clause.id.notIn?.includes(pairing.id),
          )
            ? []
            : args.include
              ? [pairing]
              : args.where.dayOfWeek === pairing.dayOfWeek
                ? [pairing]
                : [],
      ),
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn(
        async (args?: {
          where?: {
            sourcePairingId?: { in: string[] };
            targetPairingId?: { in: string[] };
          };
        }) =>
          successors.filter((row) => {
            if (args?.where?.sourcePairingId) {
              return args.where.sourcePairingId.in.includes(row.sourcePairingId);
            }
            if (args?.where?.targetPairingId) {
              return args.where.targetPairingId.in.includes(row.targetPairingId);
            }
            return true;
          }),
      ),
    },
    schoolCalendarDay: {
      findUnique: vi.fn(async () =>
        state.holiday ? { isSchoolDay: false } : null,
      ),
    },
    programCalendarDay: {
      count: vi.fn(async () => (state.noTutoring ? 1 : 0)),
    },
    session: { count: vi.fn(async () => (state.absent ? 1 : 0)) },
    sessionPlan: { count: vi.fn(async ({ where }: { where: { assignments: { some: { pairingId: { in: string[] } } } } }) =>
      publishedPairingIds.filter(id => where.assignments.some.pairingId.in.includes(id)).length) },
    sessionPlanCohort: {
      findMany: vi.fn(
        async (): Promise<
          { id: string; startsAt: Date; plan: { timeZone: string } }[]
        > => [],
      ),
    },
    sessionTuteeExcuse: {
      findMany: vi.fn(
        async (args?: {
          where?: { cohortId?: string; status?: { in?: string[] } };
        }) =>
          excuses.filter(
            (row) =>
              (!args?.where?.cohortId ||
                row.cohortId === args.where.cohortId) &&
              (!args?.where?.status?.in ||
                args.where.status.in.includes(row.status)),
          ),
      ),
    },
    sessionParticipantExecution: {
      findMany: vi.fn(
        async (args?: { where?: { participantId?: { in?: string[] } } }) =>
          participantExecutions.filter(
            (row) =>
              !args?.where?.participantId?.in ||
              args.where.participantId.in.includes(row.participantId),
          ),
      ),
    },
    sessionPlanParticipant: {
      findMany: vi.fn(
        async (args?: { where?: { id?: { in?: string[] } } }) =>
          planParticipants.filter(
            (row) =>
              !args?.where?.id?.in || args.where.id.in.includes(row.id),
          ),
      ),
    },
    studentProfileOwnership: {
      findMany: vi.fn(async () => [
        { userId: "retained-owner", tuteeId: "student" },
      ]),
    },
    emailDelivery: {
      createMany: vi.fn(async ({ data }: { data: Delivery[] }) => {
        let count = 0;
        for (const item of data)
          if (!rows.has(item.reminderKey)) {
            rows.set(item.reminderKey, {
              ...item,
              status: "PENDING",
              leaseUntil: null,
              attemptStartedAt: null,
            });
            count++;
          }
        return { count };
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: {
            reminderKey: string;
            leaseUntil?: null;
            attemptStartedAt?: null;
            OR?: Array<{
              status?: string;
              NOT?: { context?: { equals?: string } };
            }>;
          };
          data: Partial<Delivery>;
        }) => {
          const row = rows.get(where.reminderKey);
          if (!row || row.leaseUntil || row.attemptStartedAt) {
            return { count: 0 };
          }
          const matchesBranch = (where.OR ?? []).some((branch) => {
            if (branch.status && row.status !== branch.status) return false;
            if (
              branch.NOT?.context?.equals !== undefined &&
              row.context.fingerprint === branch.NOT.context.equals
            ) {
              return false;
            }
            return true;
          });
          if (!matchesBranch) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      ),
    },
  };
  return {
    features,
    client,
    db: client as unknown as DomainDb,
    settings,
    user,
    meeting,
    interview,
    pairing,
    state,
    rows,
    successors,
    publishedPairingIds,
    refreshSchedules,
    excuses,
    participantExecutions,
    planParticipants,
    policyAcceptances,
    retiredHistoryOwnerships,
    extraUsers,
  };
}

describe("upcoming event reminders", () => {
  it("fast-exits in one SQL probe during a live term when no non-recurring or recurring slot touches a reminder window", async () => {
    const f = fixture("tutoring");
    const queryRaw = vi.fn(async () => [
      { enabled: true, hasDueNonRecurring: false, hasDueRecurring: false },
    ]);
    const dbWithRaw = Object.assign({}, f.client, { $queryRaw: queryRaw }) as unknown as DomainDb;
    expect(await queueEventReminders(dbWithRaw, hourBefore)).toBe(0);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(f.client.programSettings.findUnique).not.toHaveBeenCalled();
    expect(f.client.pairing.findMany).not.toHaveBeenCalled();
  });

  it("includes opted-out reminder candidates only while required and keeps the global gate authoritative", async () => {
    const f = fixture();
    f.user.emailEventReminders = false;
    f.settings.notificationLocks = { reminders: { emailLocked: true } };
    expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
    expect(JSON.stringify(f.client.user.findMany.mock.calls[0])).not.toContain("emailEventReminders");
    const row = [...f.rows.values()][0]!;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
    f.settings.notificationLocks = {};
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.settings.notificationLocks = { reminders: { emailLocked: true } };
    f.settings.emailNotificationsEnabled = false;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
  });
  it.each(["interview", "meeting"] as const)(
    "honors the effective %s module gate at queue and preflight, not staged changes",
    async (kind) => {
      const f = fixture(kind);
      const feature = {
        key: kind === "interview" ? "INTERVIEWS" : "MEETINGS",
        enabled: true,
        pendingEnabled: false,
      };
      f.features.push(feature);
      await queueEventReminders(f.db, hourBefore);
      const row = [...f.rows.values()][0]!;
      expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
      feature.enabled = false;
      feature.pendingEnabled = true;
      expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
      f.rows.clear();
      expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    },
  );

  it("routes a dual tutor/tutee account to its student assignment without disclosing peers", async () => {
    const f = fixture("tutoring");
    f.user.tutorId = "unrelated-tutor";
    f.user.tuteeMember = true;
    f.user.studentId = "student";
    f.policyAcceptances.push({
      id: "pa-dual-routing",
      userId: f.user.id,
      slug: "tutee-policy",
      acceptedAt: hourBefore,
    });
    await queueEventReminders(f.db, hourBefore);
    const row = [...f.rows.values()][0]!;
    expect(row.destination).toBe("/student?view=schedule#sessions");
    expect(JSON.stringify(row.context.emailDetail)).not.toContain("Emma Tutee");
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
  });
  it.each([1440, 60])(
    "has exact %imin boundaries and a ten-minute grace, with no after-start catch-up",
    (lead) => {
      const due = new Date(start.getTime() - lead * 60_000);
      expect(reminderIsDue(start, lead, new Date(due.getTime() - 1))).toBe(
        false,
      );
      expect(reminderIsDue(start, lead, due)).toBe(true);
      expect(
        reminderIsDue(start, lead, new Date(due.getTime() + 600_000)),
      ).toBe(true);
      expect(
        reminderIsDue(start, lead, new Date(due.getTime() + 600_001)),
      ).toBe(false);
      expect(reminderIsDue(start, lead, start)).toBe(false);
    },
  );

  it("queues both thresholds independently and deduplicates repeated/concurrent sweeps", async () => {
    const f = fixture();
    await Promise.all([
      queueEventReminders(f.db, hourBefore),
      queueEventReminders(f.db, hourBefore),
    ]);
    expect(f.rows.size).toBe(1);
    await queueEventReminders(f.db, new Date(start.getTime() - 86_400_000));
    expect(
      [...f.rows.values()].map((row) => row.context.leadMinutes).sort(),
    ).toEqual([1440, 60]);
    expect(f.client.emailDelivery.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
  });

  it("uses separate keys for occurrence, threshold, account and delivery address", () => {
    const context = {
      kind: "meeting" as const,
      sourceId: "meeting",
      startsAt: start.toISOString(),
      leadMinutes: 60 as const,
    };
    const key = reminderKey(context, "user", "primary@example.test");
    expect(
      new Set([
        key,
        reminderKey(
          { ...context, leadMinutes: 1440 },
          "user",
          "primary@example.test",
        ),
        reminderKey(context, "user", "secondary@example.test"),
        reminderKey(context, "other", "primary@example.test"),
        reminderKey(
          { ...context, startsAt: "2026-10-29T07:30:00.000Z" },
          "user",
          "primary@example.test",
        ),
      ]).size,
    ).toBe(5);
  });

  it("honors the global gate, optional preference and secondary-address switch", async () => {
    const f = fixture();
    f.settings.emailNotificationsEnabled = false;
    expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    f.settings.emailNotificationsEnabled = true;
    f.user.emailEventReminders = false;
    expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    f.user.emailEventReminders = true;
    f.user.emailSecondaryRecipients = true;
    expect(await queueEventReminders(f.db, hourBefore)).toBe(2);
  });

  it("rechecks source deletion/rescheduling, opt-out, participant eligibility and verified-address ownership", async () => {
    const f = fixture();
    await queueEventReminders(f.db, hourBefore);
    const row = [...f.rows.values()][0]!;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
    f.state.sourceExists = false;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.state.sourceExists = true;
    f.meeting.date = new Date(start.getTime() + 60_000);
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.meeting.date = start;
    f.user.emailEventReminders = false;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.user.emailEventReminders = true;
    f.state.eligible = false;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.state.eligible = true;
    f.user.emails = [];
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
  });

  it("rejects late sends, changed timezones and tampered email detail", async () => {
    const f = fixture();
    await queueEventReminders(f.db, hourBefore);
    const row = [...f.rows.values()][0]!;
    expect(
      await validateEventReminder(
        f.db,
        row,
        new Date(hourBefore.getTime() + 600_001),
      ),
    ).toBe(false);
    f.settings.timeZone = "America/New_York";
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.settings.timeZone = "Asia/Shanghai";
    expect(
      await validateEventReminder(
        f.db,
        {
          ...row,
          context: {
            ...row.context,
            emailDetail: { en: "Injected", zh: "注入" },
          },
        },
        hourBefore,
      ),
    ).toBe(false);
  });

  it("refreshes a changed unsent occurrence without resending accepted or changing leased mail", async () => {
    const f = fixture();
    await queueEventReminders(f.db, hourBefore);
    const row = [...f.rows.values()][0]!;
    f.meeting.title = "Updated team meeting";
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    await queueEventReminders(f.db, hourBefore);
    expect(f.rows.size).toBe(1);
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
    row.status = "SENT";
    f.meeting.title = "Another title";
    await queueEventReminders(f.db, hourBefore);
    expect(row.status).toBe("SENT");
    expect(JSON.stringify(row.context)).not.toContain("Another title");
    row.status = "PENDING";
    row.leaseUntil = new Date();
    await queueEventReminders(f.db, hourBefore);
    expect(JSON.stringify(row.context)).not.toContain("Another title");
  });

  it("includes the full interview panel and linked qualification applicant, never a raw application email", async () => {
    const f = fixture("interview");
    await queueEventReminders(f.db, hourBefore);
    expect(f.rows.size).toBe(1);
    expect(JSON.stringify(f.client.user.findMany.mock.calls[0])).toContain(
      '"in":["applicant","tutor"]',
    );
    f.interview.invalidatedAt = new Date();
    expect(
      await validateEventReminder(f.db, [...f.rows.values()][0]!, hourBefore),
    ).toBe(false);
  });

  it("routes panelist interview reminders to /schedule#tutor-interviews and non-panel qualification applicants to /dashboard#qualification-requests across both 24h and 1h windows (#1491)", async () => {
    const f = fixture("interview");
    const panelistUser = {
      ...f.user,
      id: "panelist-user",
      email: "panelist@example.test",
      tutorId: "tutor",
      emails: [{ email: "panelist@example.test", verifiedAt: new Date() }],
    };
    const applicantUser = {
      ...f.user,
      id: "applicant-user",
      email: "applicant-tutor@example.test",
      tutorId: "applicant",
      emails: [
        { email: "applicant-tutor@example.test", verifiedAt: new Date() },
      ],
    };
    f.client.user.findMany.mockImplementation(async () => [
      panelistUser,
      applicantUser,
    ]);
    f.client.user.findFirst.mockImplementation(async (args?: unknown) => {
      const serialized = JSON.stringify(args ?? {});
      if (serialized.includes("applicant-user")) return applicantUser;
      if (serialized.includes("panelist-user")) return panelistUser;
      return null;
    });

    const dayBefore = new Date(start.getTime() - 1440 * 60_000);
    for (const [nowWindow, expectedLead] of [
      [dayBefore, 1440],
      [hourBefore, 60],
    ] as const) {
      expect(await queueEventReminders(f.db, nowWindow)).toBe(2);
      const windowRows = [...f.rows.values()].filter(
        (row) => row.context.leadMinutes === expectedLead,
      );
      expect(windowRows).toHaveLength(2);
      const panelRow = windowRows.find((r) => r.userId === "panelist-user")!;
      const applicantRow = windowRows.find(
        (r) => r.userId === "applicant-user",
      )!;
      expect(panelRow.destination).toBe("/schedule#tutor-interviews");
      expect(applicantRow.destination).toBe("/dashboard#qualification-requests");
      expect(panelRow.context.fingerprint).not.toBe(
        applicantRow.context.fingerprint,
      );
      expect(await validateEventReminder(f.db, panelRow, nowWindow)).toBe(true);
      expect(await validateEventReminder(f.db, applicantRow, nowWindow)).toBe(
        true,
      );
      // A stale or tampered row sending the non-panel applicant to the panel schedule must fail preflight.
      expect(
        await validateEventReminder(
          f.db,
          { ...applicantRow, destination: "/schedule#tutor-interviews" },
          nowWindow,
        ),
      ).toBe(false);
    }

    // An existing unsent PENDING row with the old destination/fingerprint is refreshed in place.
    const applicantHourRow = [...f.rows.values()].find(
      (r) => r.userId === "applicant-user" && r.context.leadMinutes === 60,
    )!;
    applicantHourRow.destination = "/schedule#tutor-interviews";
    applicantHourRow.context = {
      ...applicantHourRow.context,
      fingerprint: "0".repeat(64),
    };
    expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
    expect(applicantHourRow.destination).toBe(
      "/dashboard#qualification-requests",
    );
    expect(
      await validateEventReminder(f.db, applicantHourRow, hourBefore),
    ).toBe(true);
  });

  it("excludes excused meeting attendees and inactive/departed/merged accounts in the database audience", async () => {
    const f = fixture();
    await queueEventReminders(f.db, hourBefore);
    const query = JSON.stringify(f.client.user.findMany.mock.calls[0]);
    expect(query).toContain("EXCUSED_ABSENT");
    expect(query).toContain("schoolDeparture");
    expect(query).toContain("mergedIntoId");
    expect(query).toContain('"status":"ACTIVE"');
  });

  it("derives a confirmed recurring occurrence in program local time with explicit owners", async () => {
    const f = fixture("tutoring");
    await queueEventReminders(f.db, hourBefore);
    expect(f.rows.size).toBe(1);
    const row = [...f.rows.values()][0]!;
    expect(row.context.startsAt).toBe(start.toISOString());
    expect(row.event).toBe("tutoring_upcoming");
    expect(JSON.stringify(f.client.user.findMany.mock.calls[0])).toContain(
      "retained-owner",
    );
    f.pairing.scheduleConfirmed = false;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
  });

  it.each(["holiday", "noTutoring", "absent"] as const)(
    "suppresses the whole tutoring occurrence when %s becomes known after queuing",
    async (flag) => {
      const f = fixture("tutoring");
      await queueEventReminders(f.db, hourBefore);
      const row = [...f.rows.values()][0]!;
      f.state[flag] = true;
      expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
      f.rows.clear();
      expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    },
  );

  it("queries explicit tutor and assigned tutee absence on the exact school date and overlapping or 00:00–00:00 non-held block", async () => {
    const f = fixture("tutoring");
    await queueEventReminders(f.db, hourBefore);
    expect(f.client.session.count).toHaveBeenCalledWith({
      where: {
        pairingId: { in: ["pairing"] },
        tutorId: "tutor",
        date: {
          gte: new Date("2026-10-28T00:00:00Z"),
          lt: new Date("2026-10-29T00:00:00Z"),
        },
        AND: [
          {
            OR: [
              {
                startMin: { lt: 990 },
                endMin: { gt: 930 },
              },
              { startMin: 0, endMin: 0 },
            ],
          },
          {
            OR: [
              { tutorStatus: { in: ["TUTOR_ABSENT", "RESCHEDULED"] } },
              {
                tutees: {
                  some: {
                    tuteeId: { in: ["student"] },
                    status: { in: ["EXCUSED_ABSENT", "UNEXCUSED_ABSENT"] },
                  },
                },
              },
            ],
          },
        ],
      },
    });
  });

  it.each([
    { timeZone: "Asia/Shanghai", now: hourBefore },
    { timeZone: "America/New_York", now: new Date("2026-10-28T18:30:00Z") },
  ])("honors optional term calendar dates in $timeZone", async ({ timeZone, now }) => {
    const f = fixture("tutoring");
    f.settings.timeZone = timeZone;
    // The recurring session is on October 28 at 15:30 in each program zone.
    f.pairing.term.endDate = new Date("2026-10-27T00:00:00.000Z");
    expect(await queueEventReminders(f.db, now)).toBe(0);
    f.pairing.term.endDate = new Date("2026-10-28T00:00:00.000Z");
    expect(await queueEventReminders(f.db, now)).toBe(1);
    f.rows.clear();
    f.pairing.term.endDate = null;
    f.pairing.term.startDate = new Date("2026-10-29T00:00:00.000Z");
    expect(await queueEventReminders(f.db, now)).toBe(0);
    f.pairing.term.startDate = new Date("2026-10-28T00:00:00.000Z");
    expect(await queueEventReminders(f.db, now)).toBe(1);
    f.rows.clear();
    f.pairing.term.startDate = null;
    expect(await queueEventReminders(f.db, now)).toBe(1);
  });

  it("does not queue or deliver a superseded recurring assignment", async () => {
    const f = fixture("tutoring");
    await queueEventReminders(f.db, hourBefore);
    const original = [...f.rows.values()][0]!;
    expect(await validateEventReminder(f.db, original, hourBefore)).toBe(true);
    f.successors.push({ sourcePairingId: f.pairing.id, targetPairingId: "successor" });
    expect(await validateEventReminder(f.db, original, hourBefore)).toBe(false);
    f.rows.clear();
    expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    expect(f.rows.size).toBe(0);
  });

  it("lets a transitive predecessor publication suppress the successor's old weekly reminder", async () => {
    const f = fixture("tutoring");
    f.successors.push(
      { sourcePairingId: "original", targetPairingId: "intermediate" },
      { sourcePairingId: "intermediate", targetPairingId: f.pairing.id },
      { sourcePairingId: "unrelated", targetPairingId: "other-current" },
    );
    f.publishedPairingIds.push("unrelated");
    expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
    const queued = [...f.rows.values()][0]!;
    f.publishedPairingIds.push("original");
    expect(await validateEventReminder(f.db, queued, hourBefore)).toBe(false);
    f.rows.clear();
    expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    expect(f.client.sessionPlan.count).toHaveBeenLastCalledWith({ where: {
      originalDate: "2026-10-28", kind: "REGULAR",
      assignments: { some: { pairingId: { in: [f.pairing.id, "intermediate", "original"] } } },
    } });
  });

  it("deduplicates a combined tutoring group's tutor across its member pairings", async () => {
    const f = fixture("tutoring");
    f.pairing.groupId = "group";
    const members = [
      f.pairing,
      { ...f.pairing, id: "second", subject: "Physics" },
    ];
    f.client.pairing.findMany.mockImplementation(async (args) =>
      args.include || args.where.dayOfWeek === 3 ? members : [],
    );
    await queueEventReminders(f.db, hourBefore);
    expect(f.rows.size).toBe(1);
    const row = [...f.rows.values()][0]!;
    expect(row.context.kind).toBe("tutoring_group");
    expect(row.context.sourceId).toBe("group");
    expect(JSON.stringify(row.context.emailDetail)).toContain(
      "Mathematics / Physics",
    );
  });

  it.each([
    ["2026-03-08T06:30:00Z", 150],
    ["2026-11-01T05:30:00Z", 90],
  ])(
    "skips nonexistent or ambiguous DST wall time at %s",
    async (now, minutes) => {
      const f = fixture("tutoring");
      f.settings.timeZone = "America/New_York";
      f.pairing.dayOfWeek = 7;
      f.pairing.startMin = minutes;
      expect(await queueEventReminders(f.db, new Date(now))).toBe(0);
    },
  );

  it("continues through source pages rather than starving the 101st due event", async () => {
    const f = fixture();
    const meetings = Array.from({ length: 101 }, (_, index) => ({
      ...f.meeting,
      id: `meeting-${String(index).padStart(3, "0")}`,
    }));
    f.client.tutorMeeting.findMany.mockImplementation(
      async (...args: unknown[]) => {
        const options = args[0] as { cursor?: { id: string } };
        return options.cursor ? meetings.slice(100) : meetings.slice(0, 100);
      },
    );
    f.client.tutorMeeting.findUnique.mockImplementation(
      async (...args: unknown[]) => {
        const options = args[0] as { where: { id: string } };
        return meetings.find((row) => row.id === options.where.id) ?? null;
      },
    );
    await queueEventReminders(f.db, hourBefore);
    expect(f.rows.size).toBe(101);
  });

  it("excludes recovery-voided accounts in the audience query filter", async () => {
    const f = fixture("meeting");
    await queueEventReminders(f.db, hourBefore);
    const calls = f.client.user.findMany.mock.calls as unknown[][];
    const callArg = calls[0]?.[0] as
      | {
          where?: {
            AND?: Array<{
              suspendedAt?: unknown;
              mergedIntoId?: unknown;
              recoveryVoidedAt?: unknown;
            }>;
          };
        }
      | undefined;
    const accountFilter = callArg?.where?.AND?.[0];
    expect(accountFilter?.suspendedAt).toBeNull();
    expect(accountFilter?.mergedIntoId).toBeNull();
    expect(accountFilter?.recoveryVoidedAt).toBeNull();
  });

  it("leaves an excuse window after the 1-hour meeting reminder delivery window", () => {
    const endOfReminderWindow = new Date(
      hourBefore.getTime() + REMINDER_LATE_MS,
    );
    const cutoff = new Date(start.getTime() - MEETING_EXCUSE_CUTOFF_MS);
    expect(reminderIsDue(start, 60, hourBefore)).toBe(true);
    expect(reminderIsDue(start, 60, endOfReminderWindow)).toBe(true);
    expect(canExcusePersonalMeeting(start, hourBefore)).toBe(true);
    expect(canExcusePersonalMeeting(start, endOfReminderWindow)).toBe(true);
    expect(cutoff.getTime()).toBeGreaterThan(endOfReminderWindow.getTime());
    expect(canExcusePersonalMeeting(start, cutoff)).toBe(true);
    expect(
      canExcusePersonalMeeting(start, new Date(cutoff.getTime() + 1)),
    ).toBe(false);
  });

  it("candidate-filters supersededPairingIds for standalone and grouped tutoring occurrences", async () => {
    const f = fixture("tutoring");
    await queueEventReminders(f.db, hourBefore);
    const row = [...f.rows.values()][0]!;
    f.client.pairingExecutionSuccessor.findMany.mockClear();
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
    expect(f.client.pairingExecutionSuccessor.findMany).toHaveBeenCalledWith({
      where: { sourcePairingId: { in: ["pairing"] } },
      select: { sourcePairingId: true },
    });

    // Grouped occurrence also filters strictly by group member IDs.
    f.pairing.groupId = "group-1";
    const groupMembers = [
      f.pairing,
      { ...f.pairing, id: "pairing-2", subject: "Physics" },
    ];
    f.client.pairing.findMany.mockImplementation(async (args) =>
      args.include || args.where.dayOfWeek === 3 ? groupMembers : [],
    );
    f.rows.clear();
    f.client.pairingExecutionSuccessor.findMany.mockClear();
    await queueEventReminders(f.db, hourBefore);
    expect(f.client.pairingExecutionSuccessor.findMany).toHaveBeenCalledWith({
      where: { sourcePairingId: { in: ["pairing", "pairing-2"] } },
      select: { sourcePairingId: true },
    });
  });

  it("batches createMany once per page and avoids updateMany churn on unchanged repeat sweeps", async () => {
    const f = fixture("meeting");
    const secondUser = {
      ...f.user,
      id: "user-2",
      email: "user2@example.test",
      emails: [{ email: "user2@example.test", verifiedAt: new Date() }],
    };
    f.client.user.findMany.mockResolvedValue([f.user, secondUser]);
    const findManyDeliveries = vi.fn(
      async ({
        where,
      }: {
        where: {
          reminderKey: { in: string[] };
        };
      }) =>
        where.reminderKey.in
          .map((key) => f.rows.get(key))
          .filter(
            (row): row is Delivery =>
              !!row &&
              ["PENDING", "SKIPPED"].includes(row.status) &&
              row.leaseUntil === null &&
              row.attemptStartedAt === null,
          )
          .map((row) => ({
            reminderKey: row.reminderKey,
            status: row.status,
            context: row.context,
          })),
    );
    const dbWithFindMany = Object.assign({}, f.client, {
      emailDelivery: {
        ...f.client.emailDelivery,
        findMany: findManyDeliveries,
      },
    }) as unknown as DomainDb;

    // First sweep queues both users in ONE createMany call.
    expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(2);
    expect(f.client.emailDelivery.createMany).toHaveBeenCalledTimes(1);
    expect(f.client.emailDelivery.updateMany).not.toHaveBeenCalled();

    // Second sweep during the grace window with unchanged fingerprint does 0 updateMany calls.
    f.client.emailDelivery.createMany.mockClear();
    findManyDeliveries.mockClear();
    expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(0);
    expect(f.client.emailDelivery.createMany).toHaveBeenCalledTimes(1);
    expect(findManyDeliveries).toHaveBeenCalledTimes(1);
    expect(f.client.emailDelivery.updateMany).not.toHaveBeenCalled();

    // Changing the title updates ONLY stale rows.
    f.meeting.title = "Renamed meeting";
    f.client.emailDelivery.updateMany.mockClear();
    expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(2);
    expect(f.client.emailDelivery.updateMany).toHaveBeenCalledTimes(2);
  });

  describe("#1347 effective SessionTuteeExcuse on published cohorts", () => {
    type CohortFixtureParticipant = {
      id: string;
      cohortId: string;
      status: string;
      calendarSuppressed: boolean;
      tuteeId: string;
      originalTuteeId?: string;
      englishName: string;
      tuteeStatus?: string;
      userId: string;
      email: string;
      subject?: string;
      pairingId?: string;
    };

    function cohortFixture(
      participantSpecs: CohortFixtureParticipant[],
      options?: {
        extraPlanParticipants?: Array<{
          id: string;
          cohortId: string;
          status: string;
          calendarSuppressed: boolean;
          tuteeId: string;
          originalTuteeId?: string;
          englishName: string;
        }>;
      },
    ) {
      const f = fixture("tutoring");
      const cohortId = "cohort-1";
      const cohortEndsAt = new Date(start.getTime() + 45 * 60_000);
      const tutorAccount = {
        ...f.user,
        id: "tutor-user",
        email: "tutor@example.test",
        tutorId: "tutor",
        studentId: null as string | null,
        tuteeMember: false,
        emails: [{ email: "tutor@example.test", verifiedAt: new Date() }],
      };
      const studentAccounts = participantSpecs.map((spec) => ({
        ...f.user,
        id: spec.userId,
        email: spec.email,
        role: "STUDENT",
        tutorId: null as string | null,
        tutor: null,
        studentId: spec.tuteeId,
        tuteeMember: true,
        emails: [{ email: spec.email, verifiedAt: new Date() }],
      }));
      const allAccounts = [tutorAccount, ...studentAccounts];

      const allParticipants = [
        ...(options?.extraPlanParticipants ?? []).map((extra) => ({
          id: extra.id,
          cohortId: extra.cohortId,
          status: extra.status,
          calendarSuppressed: extra.calendarSuppressed,
          tuteeId: extra.tuteeId,
          tutee: {
            id: extra.tuteeId,
            englishName: extra.englishName,
            status: "ACTIVE",
          },
          _originalTuteeId: extra.originalTuteeId ?? extra.tuteeId,
        })),
        ...participantSpecs.map((spec) => ({
          id: spec.id,
          cohortId: spec.cohortId,
          status: spec.status,
          calendarSuppressed: spec.calendarSuppressed,
          tuteeId: spec.tuteeId,
          tutee: {
            id: spec.tuteeId,
            englishName: spec.englishName,
            status: spec.tuteeStatus ?? "ACTIVE",
          },
          _originalTuteeId: spec.originalTuteeId ?? spec.tuteeId,
        })),
      ];

      const assignmentsByPairing = new Map<
        string,
        { pairingId: string; subject: string; tuteeIds: string[] }
      >();
      for (const spec of participantSpecs) {
        const pairingId = spec.pairingId ?? "pairing-1";
        const existing = assignmentsByPairing.get(pairingId);
        if (existing) {
          existing.tuteeIds.push(spec.tuteeId);
        } else {
          assignmentsByPairing.set(pairingId, {
            pairingId,
            subject: spec.subject ?? "Mathematics",
            tuteeIds: [spec.tuteeId],
          });
        }
      }

      const cohort = {
        id: cohortId,
        planId: "plan-1",
        date: "2026-10-28",
        startMin: 930,
        endMin: 975,
        startsAt: start,
        endsAt: cohortEndsAt,
        roomId: "room",
        online: false,
        version: 1,
        status: "SCHEDULED",
        evidence: {
          tutorId: "tutor",
          tuteeIds: allParticipants.map((p) => p._originalTuteeId),
        },
        plan: {
          id: "plan-1",
          kind: "REGULAR",
          originalDate: "2026-10-28",
          timeZone: "Asia/Shanghai",
          tutorId: "tutor",
          tutor: { id: "tutor", englishName: "Alice Tutor", status: "ACTIVE" },
          participants: allParticipants.map(({ _originalTuteeId: _, ...rest }) => rest),
          assignments: [...assignmentsByPairing.values()],
          continuationMembers: [],
        },
      };

      f.client.pairing.findMany.mockResolvedValue([]);
      f.client.sessionPlanCohort.findMany.mockResolvedValue([
        {
          id: cohortId,
          startsAt: start,
          plan: { timeZone: "Asia/Shanghai" },
        },
      ]);
      f.client.studentProfileOwnership.findMany.mockImplementation(
        async (args?: { where?: { tuteeId?: { in?: string[] } } }) => {
          const allowed = new Set(args?.where?.tuteeId?.in ?? []);
          return participantSpecs
            .filter((spec) => allowed.has(spec.tuteeId))
            .map((spec) => ({ userId: spec.userId, tuteeId: spec.tuteeId }));
        },
      );

      const matchesUserWhere = (
        account: (typeof allAccounts)[number],
        where: {
          AND?: Array<{
            id?: string;
            OR?: Array<{
              tutorId?: string;
              tuteeMember?: boolean;
              OR?: Array<{
                studentId?: { in?: string[] };
                id?: { in?: string[] };
              }>;
            }>;
          }>;
        },
      ) => {
        const clauses = where.AND ?? [];
        for (const clause of clauses) {
          if (clause.id && account.id !== clause.id) return false;
          if (
            clause.OR?.some(
              (branch) =>
                branch.tutorId !== undefined || branch.tuteeMember === true,
            )
          ) {
            const matched = clause.OR.some((branch) => {
              if (branch.tutorId) {
                return (
                  account.tutorId === branch.tutorId &&
                  !account.tutorAccessRevoked &&
                  account.tutor?.status === "ACTIVE"
                );
              }
              if (branch.tuteeMember) {
                if (!account.tuteeMember) return false;
                return (branch.OR ?? []).some((inner) => {
                  if (inner.studentId?.in && account.studentId) {
                    return inner.studentId.in.includes(account.studentId);
                  }
                  if (inner.id?.in) {
                    return inner.id.in.includes(account.id);
                  }
                  return false;
                });
              }
              return false;
            });
            if (!matched) return false;
          }
        }
        return true;
      };

      const findCohortUser = (id: string) => {
        const matched = allAccounts.find((account) => account.id === id);
        if (matched) {
          return {
            id: matched.id,
            mergedIntoId: matched.mergedIntoId,
            recoveryVoidedAt: null as Date | null,
          };
        }
        return f.extraUsers.find((row) => row.id === id) ?? null;
      };
      f.client.user.findMany.mockImplementation(
        async (args?: {
          where?: {
            id?: { in?: string[] };
            mergedIntoId?: { not?: null };
            recoveryVoidedAt?: null;
          };
        }) => {
          if (args?.where?.id?.in && args.where.mergedIntoId?.not === null) {
            return args.where.id.in
              .map((id) => findCohortUser(id))
              .filter(
                (row): row is NonNullable<typeof row> =>
                  !!row &&
                  row.mergedIntoId !== null &&
                  row.recoveryVoidedAt === null,
              )
              .map((row) => ({ id: row.id }));
          }
          return allAccounts.filter((account) =>
            matchesUserWhere(account, (args?.where ?? {}) as never),
          );
        },
      );
      f.client.user.findFirst.mockImplementation(async (args?: { where?: unknown }) =>
        allAccounts.find((account) =>
          matchesUserWhere(account, (args?.where ?? {}) as never),
        ) ?? null,
      );
      f.client.user.findUnique.mockImplementation(
        async ({ where }: { where: { id: string } }) => findCohortUser(where.id),
      );
      f.client.user.findUniqueOrThrow.mockImplementation(
        async ({ where }: { where: { id: string } }) => {
          const found = findCohortUser(where.id);
          if (!found) throw new Error(`User not found: ${where.id}`);
          return found;
        },
      );

      readCurrentSessionReminderCohortMock.mockResolvedValue(cohort as never);

      return { f, cohort, tutorAccount, studentAccounts };
    }

    it.each(["EXCUSED", "APPROVED"] as const)(
      "suppresses both tutee and tutor reminders on a single-tutee cohort for %s excuse at 24h and 1h leads",
      async (status) => {
        const { f, cohort } = cohortFixture([
          {
            id: "part-1",
            cohortId: "cohort-1",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tuteeId: "tutee-a",
            englishName: "Emma Tutee",
            userId: "user-a",
            email: "emma@example.test",
          },
        ]);
        const dayBefore = new Date(start.getTime() - 86_400_000);
        // Before excuse: both 24h and 1h queue tutor + tutee.
        expect(await queueEventReminders(f.db, dayBefore)).toBe(2);
        expect(await queueEventReminders(f.db, hourBefore)).toBe(2);
        const queuedRows = [...f.rows.values()];
        expect(queuedRows).toHaveLength(4);
        for (const row of queuedRows) {
          const checkTime =
            row.context.leadMinutes === 1440 ? dayBefore : hourBefore;
          expect(
            await validateEventReminder(f.db, row, checkTime, {
              preloadedCohort: cohort as never,
            }),
          ).toBe(true);
        }

        // After effective excuse: admission rejects all queued rows and fresh enqueue queues 0.
        f.excuses.push({ cohortId: cohort.id, tuteeId: "tutee-a", status });
        for (const row of queuedRows) {
          const checkTime =
            row.context.leadMinutes === 1440 ? dayBefore : hourBefore;
          expect(
            await validateEventReminder(f.db, row, checkTime, {
              preloadedCohort: cohort as never,
            }),
          ).toBe(false);
        }
        f.rows.clear();
        expect(await queueEventReminders(f.db, dayBefore)).toBe(0);
        expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
        expect(f.rows.size).toBe(0);
      },
    );

    it.each(["CANCELLED", "REJECTED", "PENDING_TUTOR"] as const)(
      "keeps reminding tutee and tutor normally for non-effective %s excuse",
      async (status) => {
        const { f, cohort } = cohortFixture([
          {
            id: "part-1",
            cohortId: "cohort-1",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tuteeId: "tutee-a",
            englishName: "Emma Tutee",
            userId: "user-a",
            email: "emma@example.test",
          },
        ]);
        f.excuses.push({ cohortId: cohort.id, tuteeId: "tutee-a", status });
        expect(await queueEventReminders(f.db, hourBefore)).toBe(2);
        const rows = [...f.rows.values()];
        expect(rows.map((r) => r.userId).sort()).toEqual([
          "tutor-user",
          "user-a",
        ]);
        const tutorRow = rows.find((r) => r.userId === "tutor-user")!;
        expect(JSON.stringify(tutorRow.context.emailDetail)).toContain(
          "Emma Tutee",
        );
        for (const row of rows) {
          expect(
            await validateEventReminder(f.db, row, hourBefore, {
              preloadedCohort: cohort as never,
            }),
          ).toBe(true);
        }
      },
    );

    it("excludes an excused tutee on a multi-tutee cohort, omits them from tutor label, and suppresses tutor when all are excused", async () => {
      const { f, cohort } = cohortFixture([
        {
          id: "part-1",
          cohortId: "cohort-1",
          status: "SCHEDULED",
          calendarSuppressed: false,
          tuteeId: "tutee-a",
          englishName: "Emma Tutee",
          userId: "user-a",
          email: "emma@example.test",
        },
        {
          id: "part-2",
          cohortId: "cohort-1",
          status: "SCHEDULED",
          calendarSuppressed: false,
          tuteeId: "tutee-b",
          englishName: "Noah Tutee",
          userId: "user-b",
          email: "noah@example.test",
        },
      ]);

      // Initially all 3 (tutor + both tutees) are queued.
      expect(await queueEventReminders(f.db, hourBefore)).toBe(3);
      const beforeRows = [...f.rows.values()].map((r) => ({ ...r }));
      const oldEmmaRow = beforeRows.find((r) => r.userId === "user-a")!;
      const oldTutorRow = beforeRows.find((r) => r.userId === "tutor-user")!;
      expect(JSON.stringify(oldTutorRow.context.emailDetail)).toContain(
        "Emma Tutee, Noah Tutee",
      );

      // Emma becomes EXCUSED; Noah remains active.
      f.excuses.push({
        cohortId: cohort.id,
        tuteeId: "tutee-a",
        status: "EXCUSED",
      });
      // Stale pre-excuse reminders for Emma and Tutor fail admission.
      expect(
        await validateEventReminder(f.db, oldEmmaRow, hourBefore, {
          preloadedCohort: cohort as never,
        }),
      ).toBe(false);
      expect(
        await validateEventReminder(f.db, oldTutorRow, hourBefore, {
          preloadedCohort: cohort as never,
        }),
      ).toBe(false);

      // Fresh enqueue queues only Tutor (omitting Emma) and Noah.
      f.rows.clear();
      expect(await queueEventReminders(f.db, hourBefore)).toBe(2);
      const partialRows = [...f.rows.values()];
      expect(partialRows.map((r) => r.userId).sort()).toEqual([
        "tutor-user",
        "user-b",
      ]);
      const updatedTutorRow = partialRows.find(
        (r) => r.userId === "tutor-user",
      )!;
      const tutorDetail = updatedTutorRow.context.emailDetail as {
        en: string;
        zh: string;
      };
      expect(tutorDetail.en).toContain("Noah Tutee");
      expect(tutorDetail.en).not.toContain("Emma Tutee");
      expect(tutorDetail.zh).toContain("Noah Tutee");
      expect(tutorDetail.zh).not.toContain("Emma Tutee");
      for (const row of partialRows) {
        expect(
          await validateEventReminder(f.db, row, hourBefore, {
            preloadedCohort: cohort as never,
          }),
        ).toBe(true);
      }

      // Now Noah becomes APPROVED excused -> no active tutee remains -> tutor suppressed too!
      f.excuses.push({
        cohortId: cohort.id,
        tuteeId: "tutee-b",
        status: "APPROVED",
      });
      for (const row of partialRows) {
        expect(
          await validateEventReminder(f.db, row, hourBefore, {
            preloadedCohort: cohort as never,
          }),
        ).toBe(false);
      }
      f.rows.clear();
      expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    });

    it("suppresses the entire cohort including tutor when remaining unexcused tutees are attendance-suppressed", async () => {
      const { f, cohort } = cohortFixture([
        {
          id: "part-1",
          cohortId: "cohort-1",
          status: "SCHEDULED",
          calendarSuppressed: false,
          tuteeId: "tutee-a",
          englishName: "Emma Tutee",
          userId: "user-a",
          email: "emma@example.test",
        },
        {
          id: "part-2",
          cohortId: "cohort-1",
          status: "SCHEDULED",
          calendarSuppressed: false,
          tuteeId: "tutee-b",
          englishName: "Noah Tutee",
          userId: "user-b",
          email: "noah@example.test",
        },
      ]);

      // Tutee A is excused via SessionTuteeExcuse; Tutee B is active initially.
      f.excuses.push({
        cohortId: cohort.id,
        tuteeId: "tutee-a",
        status: "EXCUSED",
      });
      expect(await queueEventReminders(f.db, hourBefore)).toBe(2);
      const queuedRows = [...f.rows.values()];

      // Tutee B now has recorded Session absence -> mixed attendance-suppressed + excused suppresses tutor too.
      f.client.session.count.mockImplementation(
        async (args?: {
          where?: {
            AND?: Array<{
              OR?: Array<{
                tutees?: { some?: { tuteeId?: { in?: string[] } } };
              }>;
            }>;
          };
        }) => {
          const checkedIds =
            args?.where?.AND?.[1]?.OR?.[1]?.tutees?.some?.tuteeId?.in ?? [];
          // Only remaining unexcused tutee-b should be queried for attendance suppression.
          expect(checkedIds).toEqual(["tutee-b"]);
          return 1;
        },
      );
      for (const row of queuedRows) {
        expect(
          await validateEventReminder(f.db, row, hourBefore, {
            preloadedCohort: cohort as never,
          }),
        ).toBe(false);
      }
      f.rows.clear();
      expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    });

    it("matches effective excuses across execution-transferred original and target tutee IDs, including split cohorts", async () => {
      const { f, cohort } = cohortFixture(
        [
          {
            id: "part-1",
            cohortId: "cohort-1",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tuteeId: "tutee-exec-a",
            originalTuteeId: "tutee-orig-a",
            englishName: "Emma Transferred",
            userId: "user-a",
            email: "emma@example.test",
          },
          {
            id: "part-2",
            cohortId: "cohort-1",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tuteeId: "tutee-exec-b",
            originalTuteeId: "tutee-orig-b",
            englishName: "Noah Transferred",
            userId: "user-b",
            email: "noah@example.test",
          },
        ],
        {
          // Include a sibling split-cohort participant BEFORE cohort-1's participants
          // to verify index alignment with cohort.evidence.tuteeIds is preserved before filtering.
          extraPlanParticipants: [
            {
              id: "part-other-cohort",
              cohortId: "cohort-other",
              status: "SCHEDULED",
              calendarSuppressed: false,
              tuteeId: "tutee-exec-other",
              originalTuteeId: "tutee-orig-other",
              englishName: "Other Split Student",
            },
          ],
        },
      );

      // Excuse recorded under the original SessionPlanParticipant.tuteeId ("tutee-orig-a").
      f.excuses.push({
        cohortId: cohort.id,
        tuteeId: "tutee-orig-a",
        status: "EXCUSED",
      });
      expect(await queueEventReminders(f.db, hourBefore)).toBe(2);
      const rows = [...f.rows.values()];
      expect(rows.map((r) => r.userId).sort()).toEqual([
        "tutor-user",
        "user-b",
      ]);
      const tutorDetail = rows.find((r) => r.userId === "tutor-user")!.context
        .emailDetail as { en: string; zh: string };
      expect(tutorDetail.en).toContain("Noah Transferred");
      expect(tutorDetail.en).not.toContain("Emma Transferred");

      // Excuse recorded under transferred execution tuteeId ("tutee-exec-b") suppresses remaining tutee & tutor.
      f.participantExecutions.push({
        participantId: "part-2",
        tuteeId: "tutee-exec-b",
      });
      f.excuses.push({
        cohortId: cohort.id,
        tuteeId: "tutee-exec-b",
        status: "APPROVED",
      });
      for (const row of rows) {
        expect(
          await validateEventReminder(f.db, row, hourBefore, {
            preloadedCohort: cohort as never,
          }),
        ).toBe(false);
      }
      f.rows.clear();
      expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    });

    it("keeps allScheduledPairingIds for attendance suppression and recurrence identity on multi-pairing partial excuse", async () => {
      const { f, cohort } = cohortFixture([
        {
          id: "part-1",
          cohortId: "cohort-1",
          status: "SCHEDULED",
          calendarSuppressed: false,
          tuteeId: "tutee-a",
          englishName: "Emma Tutee",
          userId: "user-a",
          email: "emma@example.test",
          subject: "Physics",
          pairingId: "p1",
        },
        {
          id: "part-2",
          cohortId: "cohort-1",
          status: "SCHEDULED",
          calendarSuppressed: false,
          tuteeId: "tutee-b",
          englishName: "Noah Tutee",
          userId: "user-b",
          email: "noah@example.test",
          subject: "Mathematics",
          pairingId: "p2",
        },
      ]);

      // Two ungrouped pairings combined into one cohort: recurrence MUST stay undefined
      // even after Emma (p1) is excused, so reminderKey never mutates to tutoring:p2.
      const ungroupedPairings = [
        { ...f.pairing, id: "p1", groupId: null, startMin: 930, subject: "Physics" },
        { ...f.pairing, id: "p2", groupId: null, startMin: 930, subject: "Mathematics" },
      ];
      f.client.pairing.findMany.mockImplementation(async (args) => {
        const ids =
          typeof args.where.id === "object" ? args.where.id.in : undefined;
        if (!ids) return [];
        return ungroupedPairings.filter((p) => ids.includes(p.id));
      });

      // Before excuse: queue tutor + both tutees; recurrence is undefined.
      expect(await queueEventReminders(f.db, hourBefore)).toBe(3);
      const beforeTutorKey = [...f.rows.values()].find(
        (r) => r.userId === "tutor-user",
      )!.reminderKey;
      const beforeBobKey = [...f.rows.values()].find(
        (r) => r.userId === "user-b",
      )!.reminderKey;

      // Excuse Emma (p1). Tutor & Bob keep the SAME reminderKey (recurrence stays undefined),
      // while tutor's label omits Physics and Emma!
      f.excuses.push({
        cohortId: cohort.id,
        tuteeId: "tutee-a",
        status: "EXCUSED",
      });
      f.rows.clear();
      expect(await queueEventReminders(f.db, hourBefore)).toBe(2);
      const afterRows = [...f.rows.values()];
      const afterTutor = afterRows.find((r) => r.userId === "tutor-user")!;
      const afterBob = afterRows.find((r) => r.userId === "user-b")!;
      expect(afterTutor.context.recurrence).toBeUndefined();
      expect(afterBob.context.recurrence).toBeUndefined();
      expect(afterTutor.reminderKey).toBe(beforeTutorKey);
      expect(afterBob.reminderKey).toBe(beforeBobKey);
      const tutorDetail = afterTutor.context.emailDetail as {
        en: string;
        zh: string;
      };
      expect(tutorDetail.en).toContain("Mathematics with Noah Tutee");
      expect(tutorDetail.en).not.toContain("Physics");
      expect(tutorDetail.en).not.toContain("Emma Tutee");
      expect(
        await validateEventReminder(f.db, afterTutor, hourBefore, {
          preloadedCohort: cohort as never,
        }),
      ).toBe(true);
      expect(
        await validateEventReminder(f.db, afterBob, hourBefore, {
          preloadedCohort: cohort as never,
        }),
      ).toBe(true);

      // Legacy/unlinked Session on p1 (the excused tutee's pairing) with TUTOR_ABSENT
      // MUST still be queried via allScheduledPairingIds and suppress the cohort.
      f.client.session.count.mockImplementation(
        async (args?: {
          where?: {
            AND?: Array<{
              OR?: Array<{ pairingId?: { in?: string[] } }>;
            }>;
          };
        }) => {
          const legacyPairingIds =
            args?.where?.AND?.[0]?.OR?.[1]?.pairingId?.in ?? [];
          const overlapPairingIds =
            args?.where?.AND?.[0]?.OR?.[2]?.pairingId?.in ?? [];
          expect(legacyPairingIds).toEqual(["p1", "p2"]);
          expect(overlapPairingIds).toEqual(["p1", "p2"]);
          return 1;
        },
      );
      expect(
        await validateEventReminder(f.db, afterTutor, hourBefore, {
          preloadedCohort: cohort as never,
        }),
      ).toBe(false);
      f.rows.clear();
      expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    });

    it("does not leak an excused transferred participant's original ID into attendanceTuteeIds when evidence is unaligned", async () => {
      const { f, cohort } = cohortFixture([
        {
          id: "part-1",
          cohortId: "cohort-1",
          status: "SCHEDULED",
          calendarSuppressed: false,
          tuteeId: "tutee-exec-a",
          originalTuteeId: "tutee-orig-a",
          englishName: "Emma Transferred",
          userId: "user-a",
          email: "emma@example.test",
        },
        {
          id: "part-2",
          cohortId: "cohort-1",
          status: "SCHEDULED",
          calendarSuppressed: false,
          tuteeId: "tutee-exec-b",
          originalTuteeId: "tutee-orig-b",
          englishName: "Noah Transferred",
          userId: "user-b",
          email: "noah@example.test",
        },
      ]);
      // Make cohort.evidence.tuteeIds unaligned (length !== participants.length) while still containing orig-a.
      cohort.evidence.tuteeIds = ["tutee-orig-a", "tutee-orig-b", "tutee-extra"];
      f.planParticipants.push(
        { id: "part-1", tuteeId: "tutee-orig-a" },
        { id: "part-2", tuteeId: "tutee-orig-b" },
      );
      // Emma is excused under her transferred exec ID, not orig-a.
      f.excuses.push({
        cohortId: cohort.id,
        tuteeId: "tutee-exec-a",
        status: "EXCUSED",
      });

      let queriedAttendanceIds: string[] = [];
      f.client.session.count.mockImplementation(
        async (args?: {
          where?: {
            AND?: Array<{
              OR?: Array<{
                tutees?: { some?: { tuteeId?: { in?: string[] } } };
              }>;
            }>;
          };
        }) => {
          queriedAttendanceIds =
            args?.where?.AND?.[1]?.OR?.[1]?.tutees?.some?.tuteeId?.in ?? [];
          return 0;
        },
      );

      expect(await queueEventReminders(f.db, hourBefore)).toBe(2);
      expect(queriedAttendanceIds).not.toContain("tutee-exec-a");
      expect(queriedAttendanceIds).not.toContain("tutee-orig-a");
      expect(queriedAttendanceIds).toContain("tutee-exec-b");
      expect(queriedAttendanceIds).toContain("tutee-orig-b");
    });
  });

  describe("#1348 ScheduledProgramRefresh suppression for unpublished recurring pairings", () => {
    it.each(["standalone", "group"] as const)(
      "includes unpublished %s pairing strictly before executeAt and suppresses at/overlapping/after executeAt in enqueue and validate",
      async (mode) => {
        const f = fixture("tutoring");
        if (mode === "group") {
          f.pairing.groupId = "group-refresh";
          const members = [
            f.pairing,
            { ...f.pairing, id: "pairing-2", subject: "Physics" },
          ];
          f.client.pairing.findMany.mockImplementation(async (args) =>
            args.include || args.where.dayOfWeek === 3 ? members : [],
          );
        }
        // Session window is [start, start + 60m] = [07:30Z, 08:30Z].
        const endsAt = new Date(start.getTime() + 60 * 60_000);
        const savedBeforeStart = new Date(hourBefore.getTime() - 3_600_000);

        // 1. Session finishes strictly before executeAt -> included.
        f.refreshSchedules.push({
          sourceTermId: f.pairing.termId,
          state: "SCHEDULED",
          executeAt: new Date(endsAt.getTime() + 1),
          version: 1,
          updatedAt: savedBeforeStart,
        });
        expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
        const beforeRow = [...f.rows.values()][0]!;
        expect(await validateEventReminder(f.db, beforeRow, hourBefore)).toBe(
          true,
        );

        // 2. Session finishes right at executeAt (endsAt === executeAt) -> still included.
        f.refreshSchedules[0]!.executeAt = endsAt;
        expect(await validateEventReminder(f.db, beforeRow, hourBefore)).toBe(
          true,
        );

        // 3. Session overlaps executeAt (startsAt < executeAt < endsAt) -> suppressed in validate and enqueue!
        f.refreshSchedules[0]!.executeAt = new Date(
          start.getTime() + 30 * 60_000,
        );
        expect(await validateEventReminder(f.db, beforeRow, hourBefore)).toBe(
          false,
        );
        f.rows.clear();
        expect(await queueEventReminders(f.db, hourBefore)).toBe(0);

        // 4. Session starts at exact executeAt -> suppressed!
        f.refreshSchedules[0]!.executeAt = start;
        expect(await validateEventReminder(f.db, beforeRow, hourBefore)).toBe(
          false,
        );
        expect(await queueEventReminders(f.db, hourBefore)).toBe(0);

        // 5. Session starts after executeAt -> suppressed!
        f.refreshSchedules[0]!.executeAt = new Date(start.getTime() - 60_000);
        expect(await validateEventReminder(f.db, beforeRow, hourBefore)).toBe(
          false,
        );
        expect(await queueEventReminders(f.db, hourBefore)).toBe(0);

        // 6. CANCELLED refresh does not suppress!
        f.refreshSchedules[0]!.state = "CANCELLED";
        expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
        expect(
          await validateEventReminder(
            f.db,
            [...f.rows.values()][0]!,
            hourBefore,
          ),
        ).toBe(true);

        // 7. SCHEDULED refresh for a different sourceTermId does not suppress!
        f.refreshSchedules[0]!.state = "SCHEDULED";
        f.refreshSchedules[0]!.sourceTermId = "other-term";
        f.rows.clear();
        expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
      },
    );
  });

  describe("#1351 Term.startDate / Term.endDate calendar date boundaries", () => {
    it("handles Asia/Shanghai early-morning startDate (prior UTC day) and late endDate inclusively", async () => {
      const f = fixture("tutoring");
      f.settings.timeZone = "Asia/Shanghai";
      f.pairing.term.startDate = new Date("2026-10-28T00:00:00.000Z");
      f.pairing.term.endDate = new Date("2026-10-28T00:00:00.000Z");

      // Early morning on startDate: 2026-10-28 07:30 Asia/Shanghai = 2026-10-27T23:30:00Z (prior UTC day!).
      const earlyMorningStart = new Date("2026-10-27T23:30:00.000Z");
      const earlyNow = new Date(earlyMorningStart.getTime() - 3_600_000);
      f.pairing.dayOfWeek = 3; // Wed 2026-10-28
      f.pairing.startMin = 450; // 07:30
      f.pairing.endMin = 510; // 08:30
      expect(await queueEventReminders(f.db, earlyNow)).toBe(1);
      expect(
        await validateEventReminder(f.db, [...f.rows.values()][0]!, earlyNow),
      ).toBe(true);

      // Late evening on day BEFORE startDate: 2026-10-27 23:00 Asia/Shanghai = 2026-10-27T15:00:00Z -> excluded.
      f.rows.clear();
      const prevNightStart = new Date("2026-10-27T15:00:00.000Z");
      f.pairing.dayOfWeek = 2; // Tue 2026-10-27
      f.pairing.startMin = 1380; // 23:00
      f.pairing.endMin = 1425; // 23:45
      expect(
        await queueEventReminders(
          f.db,
          new Date(prevNightStart.getTime() - 3_600_000),
        ),
      ).toBe(0);

      // Late evening on endDate: 2026-10-28 22:00 Asia/Shanghai = 2026-10-28T14:00:00Z -> included.
      f.rows.clear();
      const endNightStart = new Date("2026-10-28T14:00:00.000Z");
      const endNightNow = new Date(endNightStart.getTime() - 3_600_000);
      f.pairing.dayOfWeek = 3; // Wed 2026-10-28
      f.pairing.startMin = 1320; // 22:00
      f.pairing.endMin = 1380; // 23:00
      expect(await queueEventReminders(f.db, endNightNow)).toBe(1);
      expect(
        await validateEventReminder(
          f.db,
          [...f.rows.values()][0]!,
          endNightNow,
        ),
      ).toBe(true);

      // Early morning on day AFTER endDate: 2026-10-29 07:30 Asia/Shanghai = 2026-10-28T23:30:00Z -> excluded.
      f.rows.clear();
      const afterEndStart = new Date("2026-10-28T23:30:00.000Z");
      f.pairing.dayOfWeek = 4; // Thu 2026-10-29
      f.pairing.startMin = 450; // 07:30
      f.pairing.endMin = 510; // 08:30
      expect(
        await queueEventReminders(
          f.db,
          new Date(afterEndStart.getTime() - 3_600_000),
        ),
      ).toBe(0);
    });

    it("handles America/New_York negative-offset and DST spring-forward/fall-back term boundaries without shifting dates", async () => {
      const f = fixture("tutoring");
      f.settings.timeZone = "America/New_York";
      f.pairing.term.startDate = new Date("2026-10-28T00:00:00.000Z");
      f.pairing.term.endDate = new Date("2026-10-28T00:00:00.000Z");

      // Evening BEFORE startDate: 2026-10-27 21:00 EDT = 2026-10-28T01:00:00Z!
      // Both raw instant comparison AND programDateKey(utcMidnight, "America/New_York") would falsely include this.
      const prevEveningStart = new Date("2026-10-28T01:00:00.000Z");
      f.pairing.dayOfWeek = 2; // Tue 2026-10-27
      f.pairing.startMin = 1260; // 21:00
      f.pairing.endMin = 1320; // 22:00
      expect(
        await queueEventReminders(
          f.db,
          new Date(prevEveningStart.getTime() - 3_600_000),
        ),
      ).toBe(0);

      // Evening ON endDate: 2026-10-28 21:00 EDT = 2026-10-29T01:00:00Z -> included!
      const endEveningStart = new Date("2026-10-29T01:00:00.000Z");
      const endEveningNow = new Date(endEveningStart.getTime() - 3_600_000);
      f.pairing.dayOfWeek = 3; // Wed 2026-10-28
      f.pairing.startMin = 1260; // 21:00
      f.pairing.endMin = 1320; // 22:00
      expect(await queueEventReminders(f.db, endEveningNow)).toBe(1);
      const endEveningRow = [...f.rows.values()][0]!;
      expect(
        await validateEventReminder(f.db, endEveningRow, endEveningNow),
      ).toBe(true);

      // Shortening term.endDate after enqueue rejects admission.
      f.pairing.term.endDate = new Date("2026-10-27T00:00:00.000Z");
      expect(
        await validateEventReminder(f.db, endEveningRow, endEveningNow),
      ).toBe(false);

      // DST fall-back day (2026-11-01, Sunday — make specific weekend test dates school days):
      const weekendSchoolDays = new Map<string, number>([
        ["2026-10-31", 6],
        ["2026-11-01", 7],
        ["2026-03-07", 6],
        ["2026-03-08", 7],
      ]);
      f.client.schoolCalendarDay.findUnique.mockImplementation(
        async (args?: { where?: { date?: string } }) => {
          const wd = args?.where?.date
            ? weekendSchoolDays.get(args.where.date)
            : undefined;
          return wd ? ({ isSchoolDay: true, timetableWeekday: wd } as never) : null;
        },
      );
      f.pairing.term.startDate = new Date("2026-11-01T00:00:00.000Z");
      f.pairing.term.endDate = new Date("2026-11-01T00:00:00.000Z");

      // 2026-10-31 22:00 EDT = 2026-11-01T02:00:00Z -> before startDate -> excluded.
      f.rows.clear();
      f.pairing.dayOfWeek = 6;
      f.pairing.startMin = 1320;
      f.pairing.endMin = 1380;
      expect(
        await queueEventReminders(
          f.db,
          new Date(Date.parse("2026-11-01T02:00:00.000Z") - 3_600_000),
        ),
      ).toBe(0);

      // 2026-11-01 21:00 EST = 2026-11-02T02:00:00Z -> on endDate (post fall-back) -> included!
      f.rows.clear();
      f.pairing.dayOfWeek = 7;
      f.pairing.startMin = 1260;
      f.pairing.endMin = 1320;
      const fallBackNow = new Date(
        Date.parse("2026-11-02T02:00:00.000Z") - 3_600_000,
      );
      expect(await queueEventReminders(f.db, fallBackNow)).toBe(1);
      expect(
        await validateEventReminder(
          f.db,
          [...f.rows.values()][0]!,
          fallBackNow,
        ),
      ).toBe(true);

      // DST spring-forward day (2026-03-08, Sunday):
      f.pairing.term.startDate = new Date("2026-03-08T00:00:00.000Z");
      f.pairing.term.endDate = new Date("2026-03-08T00:00:00.000Z");

      // 2026-03-07 22:00 EST = 2026-03-08T03:00:00Z -> before startDate -> excluded.
      f.rows.clear();
      f.pairing.dayOfWeek = 6;
      f.pairing.startMin = 1320;
      f.pairing.endMin = 1380;
      expect(
        await queueEventReminders(
          f.db,
          new Date(Date.parse("2026-03-08T03:00:00.000Z") - 3_600_000),
        ),
      ).toBe(0);

      // 2026-03-08 21:00 EDT = 2026-03-09T01:00:00Z -> on endDate (post spring-forward) -> included!
      f.rows.clear();
      f.pairing.dayOfWeek = 7;
      f.pairing.startMin = 1260;
      f.pairing.endMin = 1320;
      const springForwardNow = new Date(
        Date.parse("2026-03-09T01:00:00.000Z") - 3_600_000,
      );
      expect(await queueEventReminders(f.db, springForwardNow)).toBe(1);
      expect(
        await validateEventReminder(
          f.db,
          [...f.rows.values()][0]!,
          springForwardNow,
        ),
      ).toBe(true);
    });
  });

  describe("#1417 Pairing.scheduleEffectiveFrom for unpublished recurring reminders", () => {
    it("suppresses single recurring pairings strictly before scheduleEffectiveFrom and sends on/after", async () => {
      const f = fixture("tutoring");
      // Occurrence date is Wed 2026-10-28 (dayOfWeek=3, 15:30 Asia/Shanghai = 07:30Z).
      f.pairing.scheduleEffectiveFrom = "2026-11-02";

      // 1. Before scheduleEffectiveFrom: pairing.findMany scan excludes it AND occurrence() rejects it.
      const scanWhereClauses: unknown[] = [];
      f.client.pairing.findMany.mockImplementation(async (args) => {
        if (!args.include) scanWhereClauses.push(args.where);
        return args.include || args.where.dayOfWeek === f.pairing.dayOfWeek
          ? [f.pairing]
          : [];
      });
      expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
      expect(f.rows.size).toBe(0);
      expect(JSON.stringify(scanWhereClauses)).toContain(
        '"scheduleEffectiveFrom":null',
      );
      expect(JSON.stringify(scanWhereClauses)).toContain(
        '"scheduleEffectiveFrom":{"lte":"2026-10-28"}',
      );

      // 2. On exact scheduleEffectiveFrom ("2026-10-28"): queued and valid!
      f.pairing.scheduleEffectiveFrom = "2026-10-28";
      expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
      const onDateRow = [...f.rows.values()][0]!;
      expect(await validateEventReminder(f.db, onDateRow, hourBefore)).toBe(
        true,
      );

      // 3. Pushing scheduleEffectiveFrom forward after enqueue rejects pre-SMTP validation!
      f.pairing.scheduleEffectiveFrom = "2026-10-29";
      expect(await validateEventReminder(f.db, onDateRow, hourBefore)).toBe(
        false,
      );

      // 4. Strictly after scheduleEffectiveFrom ("2026-10-26"): queued and valid!
      f.rows.clear();
      f.pairing.scheduleEffectiveFrom = "2026-10-26";
      expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
      expect(
        await validateEventReminder(f.db, [...f.rows.values()][0]!, hourBefore),
      ).toBe(true);
    });

    it("suppresses a PairingGroup when all or any member has scheduleEffectiveFrom > date", async () => {
      const f = fixture("tutoring");
      f.pairing.groupId = "group-eff";
      const memberA = {
        ...f.pairing,
        id: "p-a",
        subject: "Physics",
        scheduleEffectiveFrom: null as string | null,
      };
      const memberB = {
        ...f.pairing,
        id: "p-b",
        subject: "Mathematics",
        scheduleEffectiveFrom: "2026-11-02" as string | null,
      };
      f.client.pairing.findMany.mockImplementation(async (args) =>
        args.include || args.where.dayOfWeek === 3 ? [memberA, memberB] : [],
      );

      // Even if memberA has scheduleEffectiveFrom: null, memberB defers the whole group.
      expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
      expect(f.rows.size).toBe(0);

      // Once memberB becomes effective on 2026-10-28, the group sends normally.
      memberB.scheduleEffectiveFrom = "2026-10-28";
      expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
      const row = [...f.rows.values()][0]!;
      expect(row.context.kind).toBe("tutoring_group");
      expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);

      // Deferring either member after enqueue invalidates admission.
      memberA.scheduleEffectiveFrom = "2026-11-02";
      expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    });

    it("guards the raw SQL fast-exit probe against pairings with future scheduleEffectiveFrom", async () => {
      const f = fixture("tutoring");
      let capturedSql = "";
      const queryRaw = vi.fn(async (strings: TemplateStringsArray) => {
        capturedSql = strings.join("?");
        return [
          {
            enabled: true,
            hasDueNonRecurring: false,
            hasDueRecurring: false,
          },
        ];
      });
      const dbWithRaw = Object.assign({}, f.client, {
        $queryRaw: queryRaw,
      }) as unknown as DomainDb;
      expect(await queueEventReminders(dbWithRaw, hourBefore)).toBe(0);
      expect(capturedSql).toContain('p."scheduleEffectiveFrom" IS NULL');
      expect(capturedSql).toContain(
        'p."scheduleEffectiveFrom" <= rd.date_key',
      );
    });
  });

  describe("#1418 recipient-scoped subjects and fingerprints in shared cohorts and PairingGroups", () => {
    it("scopes tutee subjects and fingerprints in a multi-subject SessionPlanCohort without refreshing unaffected siblings on excuse", async () => {
      const f = fixture("tutoring");
      const cohortEndsAt = new Date(start.getTime() + 45 * 60_000);
      const tutorAccount = {
        ...f.user,
        id: "tutor-user",
        email: "tutor@example.test",
        tutorId: "tutor",
        studentId: null as string | null,
        tuteeMember: false,
        emails: [{ email: "tutor@example.test", verifiedAt: new Date() }],
      };
      const studentA = {
        ...f.user,
        id: "user-a",
        email: "emma@example.test",
        role: "STUDENT",
        tutorId: null as string | null,
        tutor: null,
        studentId: "tutee-a",
        tuteeMember: true,
        emails: [{ email: "emma@example.test", verifiedAt: new Date() }],
      };
      const studentB = {
        ...f.user,
        id: "user-b",
        email: "noah@example.test",
        role: "STUDENT",
        tutorId: null as string | null,
        tutor: null,
        studentId: "tutee-b",
        tuteeMember: true,
        emails: [{ email: "noah@example.test", verifiedAt: new Date() }],
      };
      const multiProfileUser = {
        ...f.user,
        id: "user-multi",
        email: "multi@example.test",
        role: "STUDENT",
        tutorId: null as string | null,
        tutor: null,
        studentId: "tutee-c",
        tuteeMember: true,
        emails: [{ email: "multi@example.test", verifiedAt: new Date() }],
      };
      const allAccounts = [tutorAccount, studentA, studentB, multiProfileUser];
      const cohort = {
        id: "cohort-multi",
        planId: "plan-multi",
        date: "2026-10-28",
        startMin: 930,
        endMin: 975,
        startsAt: start,
        endsAt: cohortEndsAt,
        roomId: "room",
        online: false,
        version: 1,
        status: "SCHEDULED",
        evidence: {
          tutorId: "tutor",
          tuteeIds: ["tutee-a", "tutee-b", "tutee-c", "tutee-d"],
        },
        plan: {
          id: "plan-multi",
          kind: "REGULAR",
          originalDate: "2026-10-28",
          timeZone: "Asia/Shanghai",
          tutorId: "tutor",
          tutor: { id: "tutor", englishName: "Alice Tutor", status: "ACTIVE" },
          participants: [
            {
              id: "part-a",
              cohortId: "cohort-multi",
              status: "SCHEDULED",
              calendarSuppressed: false,
              tuteeId: "tutee-a",
              tutee: { id: "tutee-a", englishName: "Emma Tutee", status: "ACTIVE" },
            },
            {
              id: "part-b",
              cohortId: "cohort-multi",
              status: "SCHEDULED",
              calendarSuppressed: false,
              tuteeId: "tutee-b",
              tutee: { id: "tutee-b", englishName: "Noah Tutee", status: "ACTIVE" },
            },
            {
              id: "part-c",
              cohortId: "cohort-multi",
              status: "SCHEDULED",
              calendarSuppressed: false,
              tuteeId: "tutee-c",
              tutee: { id: "tutee-c", englishName: "Mia Primary", status: "ACTIVE" },
            },
            {
              id: "part-d",
              cohortId: "cohort-multi",
              status: "SCHEDULED",
              calendarSuppressed: false,
              tuteeId: "tutee-d",
              tutee: { id: "tutee-d", englishName: "Mia Retained", status: "ACTIVE" },
            },
          ],
          assignments: [
            { pairingId: "p-phys", subject: "Physics", tuteeIds: ["tutee-a"] },
            { pairingId: "p-math", subject: "Mathematics", tuteeIds: ["tutee-b"] },
            { pairingId: "p-chem", subject: "Chemistry", tuteeIds: ["tutee-c"] },
            { pairingId: "p-bio", subject: "Biology", tuteeIds: ["tutee-d"] },
            { pairingId: "p-released", subject: "History", tuteeIds: ["tutee-b"] },
          ],
          continuationMembers: [
            {
              pairingId: "p-released",
              tuteeId: "tutee-b",
              releasedAt: new Date("2026-10-20T00:00:00Z"),
            },
          ],
        },
      };

      f.client.pairing.findMany.mockResolvedValue([]);
      f.client.sessionPlanCohort.findMany.mockResolvedValue([
        {
          id: cohort.id,
          startsAt: start,
          plan: { timeZone: "Asia/Shanghai" },
        },
      ]);
      f.client.studentProfileOwnership.findMany.mockImplementation(
        async (args?: { where?: { tuteeId?: { in?: string[] } } }) => {
          const allowed = new Set(args?.where?.tuteeId?.in ?? []);
          const ownershipRows = [
            { userId: "user-a", tuteeId: "tutee-a" },
            { userId: "user-b", tuteeId: "tutee-b" },
            { userId: "user-multi", tuteeId: "tutee-d" },
          ];
          return ownershipRows.filter((row) => allowed.has(row.tuteeId));
        },
      );
      const matches = (account: (typeof allAccounts)[number], where: Record<string, unknown>) => {
        const and = (where.AND as Array<Record<string, unknown>> | undefined) ?? [];
        for (const clause of and) {
          if (typeof clause.id === "string" && account.id !== clause.id) return false;
          if (Array.isArray(clause.OR)) {
            const branches = clause.OR as Array<{
              tutorId?: string;
              tuteeMember?: boolean;
              OR?: Array<{ studentId?: { in?: string[] }; id?: { in?: string[] } }>;
            }>;
            if (branches.some((b) => b.tutorId !== undefined || b.tuteeMember === true)) {
              const ok = branches.some((b) => {
                if (b.tutorId) {
                  return (
                    account.tutorId === b.tutorId &&
                    !account.tutorAccessRevoked &&
                    account.tutor?.status === "ACTIVE"
                  );
                }
                if (b.tuteeMember) {
                  if (!account.tuteeMember) return false;
                  return (b.OR ?? []).some(
                    (inner) =>
                      Boolean(
                        inner.studentId?.in &&
                          account.studentId &&
                          inner.studentId.in.includes(account.studentId),
                      ) || Boolean(inner.id?.in?.includes(account.id)),
                  );
                }
                return false;
              });
              if (!ok) return false;
            }
          }
        }
        return true;
      };
      f.client.user.findMany.mockImplementation(async (args?: { where?: Record<string, unknown> }) =>
        allAccounts.filter((a) => matches(a, args?.where ?? {})),
      );
      f.client.user.findFirst.mockImplementation(async (args?: { where?: Record<string, unknown> }) =>
        allAccounts.find((a) => matches(a, args?.where ?? {})) ?? null,
      );
      const findManyDeliveries = vi.fn(
        async ({ where }: { where: { reminderKey: { in: string[] } } }) =>
          where.reminderKey.in
            .map((key) => f.rows.get(key))
            .filter(
              (row): row is Delivery =>
                !!row &&
                ["PENDING", "SKIPPED"].includes(row.status) &&
                row.leaseUntil === null,
            )
            .map((row) => ({ reminderKey: row.reminderKey, context: row.context })),
      );
      const dbWithFindMany = Object.assign({}, f.client, {
        emailDelivery: {
          ...f.client.emailDelivery,
          findMany: findManyDeliveries,
        },
      }) as unknown as DomainDb;
      readCurrentSessionReminderCohortMock.mockResolvedValue(cohort as never);

      expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(4);
      const byUser = new Map(
        [...f.rows.values()].map((row) => [row.userId, { ...row }]),
      );

      // Tutor sees combined non-released subjects and active students.
      const tutorDetail = byUser.get("tutor-user")!.context.emailDetail as {
        en: string;
        zh: string;
      };
      expect(tutorDetail.en).toContain("Physics / Mathematics / Chemistry (+1)");
      expect(tutorDetail.en).not.toContain("History");
      expect(tutorDetail.en).toContain("Emma Tutee, Noah Tutee, Mia Primary (+1)");

      // Tutee A sees ONLY Physics.
      const detailA = byUser.get("user-a")!.context.emailDetail as {
        en: string;
        zh: string;
      };
      expect(detailA.en).toContain("Physics with Alice Tutor");
      expect(detailA.en).not.toContain("Mathematics");
      expect(detailA.en).not.toContain("Chemistry");
      expect(detailA.en).not.toContain("Biology");
      expect(detailA.zh).toContain("Physics（辅导伙伴：Alice Tutor");
      expect(detailA.zh).not.toContain("Mathematics");

      // Tutee B sees ONLY Mathematics (excludes sibling Physics and released History).
      const detailB = byUser.get("user-b")!.context.emailDetail as {
        en: string;
        zh: string;
      };
      expect(detailB.en).toContain("Mathematics with Alice Tutor");
      expect(detailB.en).not.toContain("Physics");
      expect(detailB.en).not.toContain("History");
      expect(detailB.zh).toContain("Mathematics（辅导伙伴：Alice Tutor");

      // Multi-profile user owns tutee-c (studentId) + tutee-d (StudentProfileOwnership): sees Chemistry / Biology ONLY.
      const detailMulti = byUser.get("user-multi")!.context.emailDetail as {
        en: string;
        zh: string;
      };
      expect(detailMulti.en).toContain("Chemistry / Biology with Alice Tutor");
      expect(detailMulti.en).not.toContain("Physics");
      expect(detailMulti.en).not.toContain("Mathematics");

      for (const row of byUser.values()) {
        expect(
          await validateEventReminder(dbWithFindMany, row, hourBefore, {
            preloadedCohort: cohort as never,
          }),
        ).toBe(true);
      }

      // Now Sibling A becomes EXCUSED (and cohort.version increments as tutee-excuse.ts does!).
      const beforeBFingerprint = byUser.get("user-b")!.context.fingerprint;
      const beforeMultiFingerprint = byUser.get("user-multi")!.context.fingerprint;
      f.excuses.push({
        cohortId: cohort.id,
        tuteeId: "tutee-a",
        status: "EXCUSED",
      });
      cohort.version += 1;

      // Excused Sibling A and Tutor (whose combined label changed) fail validation on old rows;
      // unaffected Sibling B and multi-profile user STAY VALID with unchanged fingerprints!
      expect(
        await validateEventReminder(dbWithFindMany, byUser.get("user-a")!, hourBefore, {
          preloadedCohort: cohort as never,
        }),
      ).toBe(false);
      expect(
        await validateEventReminder(dbWithFindMany, byUser.get("tutor-user")!, hourBefore, {
          preloadedCohort: cohort as never,
        }),
      ).toBe(false);
      expect(
        await validateEventReminder(dbWithFindMany, byUser.get("user-b")!, hourBefore, {
          preloadedCohort: cohort as never,
        }),
      ).toBe(true);
      expect(
        await validateEventReminder(dbWithFindMany, byUser.get("user-multi")!, hourBefore, {
          preloadedCohort: cohort as never,
        }),
      ).toBe(true);

      // Repeat sweep refreshes ONLY Tutor's row (1 updateMany), NOT Sibling B or multi-profile user!
      f.client.emailDelivery.updateMany.mockClear();
      expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(1);
      expect(f.client.emailDelivery.updateMany).toHaveBeenCalledTimes(1);
      const updatedTutor = f.rows.get(byUser.get("tutor-user")!.reminderKey)!;
      expect(
        (updatedTutor.context.emailDetail as { en: string }).en,
      ).toContain("Mathematics / Chemistry / Biology with Noah Tutee");
      expect(
        (updatedTutor.context.emailDetail as { en: string }).en,
      ).not.toContain("Physics");
      expect(
        f.rows.get(byUser.get("user-b")!.reminderKey)!.context.fingerprint,
      ).toBe(beforeBFingerprint);
      expect(
        f.rows.get(byUser.get("user-multi")!.reminderKey)!.context.fingerprint,
      ).toBe(beforeMultiFingerprint);
    });

    it("revives an unattempted SKIPPED tutee reminder when self-excuse is cancelled within the grace window without churning unaffected PENDING siblings", async () => {
      const f = fixture("tutoring");
      const cohortEndsAt = new Date(start.getTime() + 45 * 60_000);
      const tutorAccount = {
        ...f.user,
        id: "tutor-user",
        email: "tutor@example.test",
        tutorId: "tutor",
        studentId: null as string | null,
        tuteeMember: false,
        emails: [{ email: "tutor@example.test", verifiedAt: new Date() }],
      };
      const studentA = {
        ...f.user,
        id: "user-a",
        email: "emma@example.test",
        role: "STUDENT",
        tutorId: null as string | null,
        tutor: null,
        studentId: "tutee-a",
        tuteeMember: true,
        emails: [{ email: "emma@example.test", verifiedAt: new Date() }],
      };
      const studentB = {
        ...f.user,
        id: "user-b",
        email: "noah@example.test",
        role: "STUDENT",
        tutorId: null as string | null,
        tutor: null,
        studentId: "tutee-b",
        tuteeMember: true,
        emails: [{ email: "noah@example.test", verifiedAt: new Date() }],
      };
      const allAccounts = [tutorAccount, studentA, studentB];
      const cohort = {
        id: "cohort-revive",
        planId: "plan-revive",
        date: "2026-10-28",
        startMin: 930,
        endMin: 975,
        startsAt: start,
        endsAt: cohortEndsAt,
        roomId: "room",
        online: false,
        version: 1,
        status: "SCHEDULED",
        evidence: { tutorId: "tutor", tuteeIds: ["tutee-a", "tutee-b"] },
        plan: {
          id: "plan-revive",
          kind: "REGULAR",
          originalDate: "2026-10-28",
          timeZone: "Asia/Shanghai",
          tutorId: "tutor",
          tutor: { id: "tutor", englishName: "Alice Tutor", status: "ACTIVE" },
          participants: [
            {
              id: "part-a",
              cohortId: "cohort-revive",
              status: "SCHEDULED",
              calendarSuppressed: false,
              tuteeId: "tutee-a",
              tutee: { id: "tutee-a", englishName: "Emma Tutee", status: "ACTIVE" },
            },
            {
              id: "part-b",
              cohortId: "cohort-revive",
              status: "SCHEDULED",
              calendarSuppressed: false,
              tuteeId: "tutee-b",
              tutee: { id: "tutee-b", englishName: "Noah Tutee", status: "ACTIVE" },
            },
          ],
          assignments: [
            { pairingId: "p-phys", subject: "Physics", tuteeIds: ["tutee-a"] },
            { pairingId: "p-math", subject: "Mathematics", tuteeIds: ["tutee-b"] },
          ],
          continuationMembers: [],
        },
      };

      f.client.pairing.findMany.mockResolvedValue([]);
      f.client.sessionPlanCohort.findMany.mockResolvedValue([
        { id: cohort.id, startsAt: start, plan: { timeZone: "Asia/Shanghai" } },
      ]);
      f.client.studentProfileOwnership.findMany.mockResolvedValue([
        { userId: "user-a", tuteeId: "tutee-a" },
        { userId: "user-b", tuteeId: "tutee-b" },
      ]);
      f.client.user.findMany.mockResolvedValue(allAccounts);
      f.client.user.findFirst.mockImplementation(
        async (args?: { where?: { AND?: Array<{ id?: string }> } }) => {
          const targetId = args?.where?.AND?.find((c) => c.id)?.id;
          return allAccounts.find((a) => a.id === targetId) ?? null;
        },
      );
      const findManyDeliveries = vi.fn(
        async ({ where }: { where: { reminderKey: { in: string[] } } }) =>
          where.reminderKey.in
            .map((key) => f.rows.get(key))
            .filter(
              (row): row is Delivery =>
                !!row &&
                ["PENDING", "SKIPPED"].includes(row.status) &&
                row.leaseUntil === null &&
                row.attemptStartedAt === null,
            )
            .map((row) => ({
              reminderKey: row.reminderKey,
              status: row.status,
              context: row.context,
            })),
      );
      const dbWithFindMany = Object.assign({}, f.client, {
        emailDelivery: {
          ...f.client.emailDelivery,
          findMany: findManyDeliveries,
        },
      }) as unknown as DomainDb;
      readCurrentSessionReminderCohortMock.mockResolvedValue(cohort as never);

      // 1. Initial enqueue creates PENDING rows for tutor, user-a, user-b.
      expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(3);
      const rowA = [...f.rows.values()].find((r) => r.userId === "user-a")!;
      const rowB = [...f.rows.values()].find((r) => r.userId === "user-b")!;
      const rowTutor = [...f.rows.values()].find((r) => r.userId === "tutor-user")!;
      const fingerprintA = rowA.context.fingerprint;
      const fingerprintB = rowB.context.fingerprint;

      // 2. User A submits an excuse; pre-SMTP admission skips rowA (status=SKIPPED, attemptStartedAt=null).
      f.excuses.push({ cohortId: cohort.id, tuteeId: "tutee-a", status: "EXCUSED" });
      cohort.version += 1;
      expect(
        await validateEventReminder(dbWithFindMany, rowA, hourBefore, {
          preloadedCohort: cohort as never,
        }),
      ).toBe(false);
      rowA.status = "SKIPPED";
      // Sweep updates tutor row while user-b stays untouched PENDING.
      expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(1);

      // 3. Within the 10-minute grace window, User A cancels the excuse (cohort.version bumps again).
      f.excuses.length = 0;
      cohort.version += 1;
      f.client.emailDelivery.updateMany.mockClear();
      // Sweep MUST revive rowA (SKIPPED -> PENDING) and update rowTutor (2 updates),
      // while NEVER touching unchanged PENDING rowB!
      expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(2);
      expect(f.client.emailDelivery.updateMany).toHaveBeenCalledTimes(2);
      expect(rowA.status).toBe("PENDING");
      expect(rowA.context.fingerprint).toBe(fingerprintA);
      expect(rowB.context.fingerprint).toBe(fingerprintB);
      expect(rowTutor.status).toBe("PENDING");
      expect(
        await validateEventReminder(dbWithFindMany, rowA, hourBefore, {
          preloadedCohort: cohort as never,
        }),
      ).toBe(true);

      // 4. An already-attempted SKIPPED row (attemptStartedAt != null) is NEVER revived.
      rowA.status = "SKIPPED";
      rowA.attemptStartedAt = hourBefore;
      f.client.emailDelivery.updateMany.mockClear();
      expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(0);
      expect(f.client.emailDelivery.updateMany).not.toHaveBeenCalled();
      expect(rowA.status).toBe("SKIPPED");
    });

    it("returns null for a tutee whose only covering continuation pairing in a cohort was released", async () => {
      const f = fixture("tutoring");
      const cohortEndsAt = new Date(start.getTime() + 45 * 60_000);
      const tutorAccount = {
        ...f.user,
        id: "tutor-user",
        email: "tutor@example.test",
        tutorId: "tutor",
        studentId: null as string | null,
        tuteeMember: false,
        emails: [{ email: "tutor@example.test", verifiedAt: new Date() }],
      };
      const releasedStudent = {
        ...f.user,
        id: "user-released",
        email: "released@example.test",
        role: "STUDENT",
        tutorId: null as string | null,
        tutor: null,
        studentId: "tutee-released",
        tuteeMember: true,
        emails: [{ email: "released@example.test", verifiedAt: new Date() }],
      };
      const activeStudent = {
        ...f.user,
        id: "user-active",
        email: "active@example.test",
        role: "STUDENT",
        tutorId: null as string | null,
        tutor: null,
        studentId: "tutee-active",
        tuteeMember: true,
        emails: [{ email: "active@example.test", verifiedAt: new Date() }],
      };
      const allAccounts = [tutorAccount, releasedStudent, activeStudent];
      const cohort = {
        id: "cohort-released",
        planId: "plan-released",
        date: "2026-10-28",
        startMin: 930,
        endMin: 975,
        startsAt: start,
        endsAt: cohortEndsAt,
        roomId: "room",
        online: false,
        version: 1,
        status: "SCHEDULED",
        evidence: { tutorId: "tutor", tuteeIds: ["tutee-released", "tutee-active"] },
        plan: {
          id: "plan-released",
          kind: "REGULAR",
          originalDate: "2026-10-28",
          timeZone: "Asia/Shanghai",
          tutorId: "tutor",
          tutor: { id: "tutor", englishName: "Alice Tutor", status: "ACTIVE" },
          participants: [
            {
              id: "part-rel",
              cohortId: "cohort-released",
              status: "SCHEDULED",
              calendarSuppressed: false,
              tuteeId: "tutee-released",
              tutee: { id: "tutee-released", englishName: "Released Student", status: "ACTIVE" },
            },
            {
              id: "part-act",
              cohortId: "cohort-released",
              status: "SCHEDULED",
              calendarSuppressed: false,
              tuteeId: "tutee-active",
              tutee: { id: "tutee-active", englishName: "Active Student", status: "ACTIVE" },
            },
          ],
          assignments: [
            { pairingId: "p-rel", subject: "Physics", tuteeIds: ["tutee-released"] },
            { pairingId: "p-act", subject: "Mathematics", tuteeIds: ["tutee-active"] },
          ],
          continuationMembers: [
            {
              pairingId: "p-rel",
              tuteeId: "tutee-released",
              releasedAt: new Date("2026-10-20T00:00:00Z"),
            },
          ],
        },
      };

      f.client.pairing.findMany.mockResolvedValue([]);
      f.client.sessionPlanCohort.findMany.mockResolvedValue([
        { id: cohort.id, startsAt: start, plan: { timeZone: "Asia/Shanghai" } },
      ]);
      f.client.studentProfileOwnership.findMany.mockResolvedValue([
        { userId: "user-released", tuteeId: "tutee-released" },
        { userId: "user-active", tuteeId: "tutee-active" },
      ]);
      f.client.user.findMany.mockResolvedValue(allAccounts);
      readCurrentSessionReminderCohortMock.mockResolvedValue(cohort as never);

      // Only tutor + user-active are queued; user-released gets no reminder!
      expect(await queueEventReminders(f.db, hourBefore)).toBe(2);
      expect([...f.rows.values()].map((r) => r.userId).sort()).toEqual([
        "tutor-user",
        "user-active",
      ]);
    });

    it("scopes tutee subjects and fingerprints in a multi-subject unpublished PairingGroup while preserving tutor combined subjects", async () => {
      const f = fixture("tutoring");
      const groupId = "group-multi-subject";
      const tutorAccount = {
        ...f.user,
        id: "tutor-user",
        email: "tutor@example.test",
        tutorId: "tutor",
        studentId: null as string | null,
        tuteeMember: false,
        emails: [{ email: "tutor@example.test", verifiedAt: new Date() }],
      };
      const studentA = {
        ...f.user,
        id: "user-a",
        email: "emma@example.test",
        role: "STUDENT",
        tutorId: null as string | null,
        tutor: null,
        studentId: "tutee-a",
        tuteeMember: true,
        emails: [{ email: "emma@example.test", verifiedAt: new Date() }],
      };
      // Retained owner via StudentProfileOwnership only (studentId is null).
      const studentB = {
        ...f.user,
        id: "user-b",
        email: "noah@example.test",
        role: "STUDENT",
        tutorId: null as string | null,
        tutor: null,
        studentId: null as string | null,
        tuteeMember: true,
        emails: [{ email: "noah@example.test", verifiedAt: new Date() }],
      };
      const allAccounts = [tutorAccount, studentA, studentB];

      const pairingA = {
        ...f.pairing,
        id: "pg-1",
        groupId,
        subject: "Physics",
        tutees: [
          {
            tuteeId: "tutee-a",
            tutee: {
              id: "tutee-a",
              englishName: "Emma Tutee",
              status: "ACTIVE",
              user: { id: "user-a" },
            },
          },
        ],
      };
      const pairingB = {
        ...f.pairing,
        id: "pg-2",
        groupId,
        subject: "Mathematics",
        tutees: [
          {
            tuteeId: "tutee-b",
            tutee: {
              id: "tutee-b",
              englishName: "Noah Tutee",
              status: "ACTIVE",
              user: null,
            },
          },
        ],
      };
      f.client.pairing.findMany.mockImplementation(async (args) =>
        args.include || args.where.dayOfWeek === 3 ? [pairingA, pairingB] : [],
      );
      f.client.studentProfileOwnership.findMany.mockResolvedValue([
        { userId: "user-b", tuteeId: "tutee-b" },
      ]);
      f.client.user.findMany.mockResolvedValue(allAccounts);
      f.client.user.findFirst.mockImplementation(
        async (args?: { where?: { AND?: Array<{ id?: string }> } }) => {
          const targetId = args?.where?.AND?.find((c) => c.id)?.id;
          return allAccounts.find((a) => a.id === targetId) ?? null;
        },
      );

      expect(await queueEventReminders(f.db, hourBefore)).toBe(3);
      const byUser = new Map(
        [...f.rows.values()].map((row) => [row.userId, { ...row }]),
      );

      const tutorDetail = byUser.get("tutor-user")!.context.emailDetail as {
        en: string;
        zh: string;
      };
      expect(tutorDetail.en).toContain(
        "Physics / Mathematics with Emma Tutee, Noah Tutee",
      );
      const detailA = byUser.get("user-a")!.context.emailDetail as {
        en: string;
        zh: string;
      };
      expect(detailA.en).toContain("Physics with Alice Tutor");
      expect(detailA.en).not.toContain("Mathematics");
      expect(detailA.zh).toContain("Physics（辅导伙伴：Alice Tutor");
      expect(detailA.zh).not.toContain("Mathematics");

      const detailB = byUser.get("user-b")!.context.emailDetail as {
        en: string;
        zh: string;
      };
      expect(detailB.en).toContain("Mathematics with Alice Tutor");
      expect(detailB.en).not.toContain("Physics");
      expect(detailB.zh).toContain("Mathematics（辅导伙伴：Alice Tutor");
      expect(detailB.zh).not.toContain("Physics");

      for (const row of byUser.values()) {
        expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
      }

      // Changing Sibling A's subject invalidates Tutor & Sibling A, but keeps Sibling B valid!
      pairingA.subject = "Chemistry";
      expect(
        await validateEventReminder(f.db, byUser.get("tutor-user")!, hourBefore),
      ).toBe(false);
      expect(
        await validateEventReminder(f.db, byUser.get("user-a")!, hourBefore),
      ).toBe(false);
      expect(
        await validateEventReminder(f.db, byUser.get("user-b")!, hourBefore),
      ).toBe(true);
    });
  });

  describe("#1419 dual-role tutee-policy consent gate on 24h/1h event reminders", () => {
    it.each([
      { label: "active tutor", tutorAccessRevoked: false, tutorStatus: "ACTIVE" },
      { label: "revoked tutor", tutorAccessRevoked: true, tutorStatus: "ACTIVE" },
      { label: "opted-out tutor", tutorAccessRevoked: false, tutorStatus: "OPTED_OUT" },
      { label: "archived tutor", tutorAccessRevoked: false, tutorStatus: "ARCHIVED" },
      { label: "pending tutor", tutorAccessRevoked: false, tutorStatus: "PENDING" },
    ])(
      "excludes unconsented dual-role ($label) accounts from tutee recurring and cohort reminders until tutee-policy is accepted",
      async ({ tutorAccessRevoked, tutorStatus }) => {
        const f = fixture("tutoring");
        f.user.id = "dual-user";
        f.user.tutorId = "other-tutor";
        f.user.tutorAccessRevoked = tutorAccessRevoked;
        f.user.tutor = { status: tutorStatus, englishName: "Dual Tutor" };
        f.user.tuteeMember = true;
        f.user.studentId = "student";
        // Having tutor-policy alone does NOT satisfy tutee-policy!
        f.policyAcceptances.push({
          id: "pa-tutor-only",
          userId: "dual-user",
          slug: "tutor-policy",
          acceptedAt: hourBefore,
        });

        // 1. Recurring tutoring pairing: blocked without tutee-policy.
        expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
        expect(f.rows.size).toBe(0);

        // 2. Accept tutee-policy -> queues and validates cleanly.
        f.policyAcceptances.push({
          id: "pa-tutee",
          userId: "dual-user",
          slug: "tutee-policy",
          acceptedAt: hourBefore,
        });
        expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
        const recurringRow = [...f.rows.values()][0]!;
        expect(recurringRow.destination).toBe("/student?view=schedule#sessions");
        expect(
          await validateEventReminder(f.db, recurringRow, hourBefore),
        ).toBe(true);

        // Removing tutee-policy (simulating legacy pre-gate queued row) fails validateEventReminder!
        f.policyAcceptances.pop();
        expect(
          await validateEventReminder(f.db, recurringRow, hourBefore),
        ).toBe(false);

        // 3. Published SessionPlanCohort: also blocked without tutee-policy, allowed with it.
        const cohort = {
          id: "cohort-dual",
          planId: "plan-dual",
          date: "2026-10-28",
          startMin: 930,
          endMin: 975,
          startsAt: start,
          endsAt: new Date(start.getTime() + 45 * 60_000),
          roomId: "room",
          online: false,
          version: 1,
          status: "SCHEDULED",
          evidence: { tutorId: "tutor", tuteeIds: ["student"] },
          plan: {
            id: "plan-dual",
            kind: "REGULAR",
            originalDate: "2026-10-28",
            timeZone: "Asia/Shanghai",
            tutorId: "tutor",
            tutor: { id: "tutor", englishName: "Alice Tutor", status: "ACTIVE" },
            participants: [
              {
                id: "part-dual",
                cohortId: "cohort-dual",
                status: "SCHEDULED",
                calendarSuppressed: false,
                tuteeId: "student",
                tutee: {
                  id: "student",
                  englishName: "Emma Tutee",
                  status: "ACTIVE",
                },
              },
            ],
            assignments: [
              {
                pairingId: "pairing",
                subject: "Mathematics",
                tuteeIds: ["student"],
              },
            ],
            continuationMembers: [],
          },
        };
        f.rows.clear();
        f.client.pairing.findMany.mockResolvedValue([]);
        f.client.sessionPlanCohort.findMany.mockResolvedValue([
          {
            id: cohort.id,
            startsAt: start,
            plan: { timeZone: "Asia/Shanghai" },
          },
        ]);
        readCurrentSessionReminderCohortMock.mockResolvedValue(cohort as never);

        expect(await queueEventReminders(f.db, hourBefore)).toBe(0);

        // Inherited tutee-policy via valid retired-account ownership chain unlocks delivery!
        f.extraUsers.push({
          id: "retired-dual-source",
          mergedIntoId: "dual-user",
          recoveryVoidedAt: null,
        });
        f.retiredHistoryOwnerships.push({
          readerUserId: "dual-user",
          sourceUserId: "retired-dual-source",
          state: "ASSIGNED",
        });
        f.policyAcceptances.push({
          id: "pa-retired-tutee",
          userId: "retired-dual-source",
          slug: "tutee-policy",
          acceptedAt: hourBefore,
        });
        expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
        const cohortRow = [...f.rows.values()][0]!;
        expect(cohortRow.destination).toBe("/student?view=schedule#sessions");
        expect(
          await validateEventReminder(f.db, cohortRow, hourBefore, {
            preloadedCohort: cohort as never,
          }),
        ).toBe(true);
      },
    );

    it("preserves tutor-role reminder delivery for an active dual-role tutor lacking tutee-policy", async () => {
      const f = fixture("tutoring");
      // Active tutor of THIS pairing, also marked tuteeMember: true, without tutee-policy.
      f.user.tutorId = "tutor";
      f.user.tutorAccessRevoked = false;
      f.user.tutor = { status: "ACTIVE", englishName: "Alice Tutor" };
      f.user.tuteeMember = true;
      f.user.studentId = "unrelated-student";

      expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
      const row = [...f.rows.values()][0]!;
      expect(row.destination).toBe("/schedule#sessions");
      expect(JSON.stringify(row.context.emailDetail)).toContain("Emma Tutee");
      expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
    });

    it("rejects pre-SMTP validation when a queued tutee account is newly linked to a tutorId without tutee-policy, and honors retired-account inherited tutee-policy on recurring pairings", async () => {
      const f = fixture("tutoring");
      f.user.id = "student-becoming-dual";
      f.user.role = "STUDENT";
      f.user.tutorId = null;
      f.user.tutor = null;
      f.user.tuteeMember = true;
      f.user.studentId = "student";

      // 1. Initially tutee-only (tutorId: null): queued and valid without tutee-policy.
      expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
      const queuedRow = [...f.rows.values()][0]!;
      expect(await validateEventReminder(f.db, queuedRow, hourBefore)).toBe(true);

      // 2. Before SMTP, account gets linked to a tutorId (even OPTED_OUT) without tutee-policy -> rejected!
      f.user.tutorId = "newly-linked-tutor";
      f.user.tutor = { status: "OPTED_OUT", englishName: "Newly Linked" };
      expect(await validateEventReminder(f.db, queuedRow, hourBefore)).toBe(false);

      // 3. Retired-account inherited tutee-policy restores validation on the recurring pairing!
      f.extraUsers.push({
        id: "retired-source-recurring",
        mergedIntoId: "student-becoming-dual",
        recoveryVoidedAt: null,
      });
      f.retiredHistoryOwnerships.push({
        readerUserId: "student-becoming-dual",
        sourceUserId: "retired-source-recurring",
        state: "ASSIGNED",
      });
      f.policyAcceptances.push({
        id: "pa-retired-recurring",
        userId: "retired-source-recurring",
        slug: "tutee-policy",
        acceptedAt: hourBefore,
      });
      expect(await validateEventReminder(f.db, queuedRow, hourBefore)).toBe(true);
    });
  });
});
