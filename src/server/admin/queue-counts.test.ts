import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";

const { getFeaturesMock } = vi.hoisted(() => ({
  getFeaturesMock: vi.fn(async () => ({
    CREW: false,
    DISCIPLINE: false,
    SERVICE_HOURS: true,
    INTERVIEWS: true,
    EMAIL_2FA: true,
    PUBLIC_SIGNUP: true,
  })),
}));

vi.mock("~/server/program/features", () => ({
  getFeatures: getFeaturesMock,
}));

import { getDashboardTriage, getNavQueueCounts } from "./queue-counts";

function makeSignupEmptyDb() {
  return {
    term: { findFirst: vi.fn(async () => null) },
    tuteeRequestInvalidity: { findMany: vi.fn(async () => []) },
    subject: { findMany: vi.fn(async () => []) },
    tutee: { findMany: vi.fn(async () => []) },
    studentSurvey: { findMany: vi.fn(async () => []) },
    studentRequestReview: { count: vi.fn(async () => 0) },
    pairing: { findMany: vi.fn(async () => []) },
    retainedParticipant: { findMany: vi.fn(async () => []) },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getFeaturesMock.mockResolvedValue({
    CREW: false,
    DISCIPLINE: false,
    SERVICE_HOURS: true,
    INTERVIEWS: true,
    EMAIL_2FA: true,
    PUBLIC_SIGNUP: true,
  });
});

describe("queue-counts when CREW module is disabled (#1030)", () => {
  it("counts pending sessionFlags on the $queryRaw path while keeping crewReview/crewApps/crewReq omitted", async () => {
    const queryRaw = vi.fn(async (parts: TemplateStringsArray) => {
      const sql = parts.join("?");
      // SessionFlag count must not be gated behind CASE WHEN features.CREW
      expect(sql).toContain(
        '(SELECT COUNT(*)::int FROM "SessionFlag" WHERE state = \'PENDING\') AS "sessionFlags"',
      );
      return [
        {
          tutorApplications: 1,
          tutorRequests: 0,
          tuteeRequests: 0,
          accountAppeals: 0,
          translationDrafts: 0,
          studentSupport: 0,
          pendingCards: 0,
          sessionFlags: 3,
          crewApplications: 0,
          crewRequests: 0,
          approvals: 2,
        },
      ];
    });
    const db = {
      ...makeSignupEmptyDb(),
      $queryRaw: queryRaw,
    } as unknown as DomainDb;

    const counts = await getNavQueueCounts(db, "ADMIN");
    expect(counts.sessionFlags).toBe(3);
    expect(counts.crewReview).toBeUndefined();
    expect(counts.studentSupport).toBeUndefined();
    expect(counts.activity).toBe(6);

    const triage = await getDashboardTriage(db, "ADMIN");
    expect(triage?.totalOpen).toBe(6);
    expect(triage?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "flags",
          count: 3,
          href: "/admin/session-flags",
        }),
      ]),
    );
    expect(triage?.items.some((i) => i.key === "crewApps" || i.key === "crewReq")).toBe(
      false,
    );
  });

  it("counts pending sessionFlags for HEAD when CREW is disabled and hides counts for VIEWER", async () => {
    const queryRaw = vi.fn(async () => [
      {
        tutorApplications: 0,
        tutorRequests: 0,
        tuteeRequests: 0,
        accountAppeals: 0,
        translationDrafts: 0,
        studentSupport: 0,
        pendingCards: 0,
        sessionFlags: 2,
        crewApplications: 0,
        crewRequests: 0,
        approvals: 1,
      },
    ]);
    const db = {
      ...makeSignupEmptyDb(),
      $queryRaw: queryRaw,
    } as unknown as DomainDb;

    const counts = await getNavQueueCounts(db, "HEAD");
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(counts.sessionFlags).toBe(2);
    expect(counts.crewReview).toBeUndefined();
    expect(counts.activity).toBe(3);

    const triage = await getDashboardTriage(db, "HEAD");
    expect(triage?.items.find((i) => i.key === "flags")).toMatchObject({
      count: 2,
      href: "/admin/session-flags",
    });

    expect(await getNavQueueCounts(db, "VIEWER")).toEqual({});
    expect(await getDashboardTriage(db, "VIEWER")).toEqual({
      totalOpen: 0,
      activeQueues: 0,
      items: [],
    });
  });
});
