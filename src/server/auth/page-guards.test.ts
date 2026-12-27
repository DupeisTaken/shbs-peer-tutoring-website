import { describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import {
  checkFreshActorEligibility,
  evaluateActorEligibility,
  type GuardedActorRecord,
} from "./page-guards";

function makeActor(
  overrides: Partial<GuardedActorRecord> = {},
): GuardedActorRecord {
  return {
    id: "user-1",
    role: "ADMIN",
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tuteeMember: false,
    studentId: null,
    tutorId: null,
    tutorAccessRevoked: false,
    crewStatus: null,
    canTranslate: false,
    schoolDeparture: null,
    tutor: null,
    ...overrides,
  };
}

describe("page-guards Layer 1 (evaluateActorEligibility)", () => {
  it("rejects missing, merged, or recovery-voided accounts with /signin", () => {
    expect(evaluateActorEligibility(null)).toMatchObject({
      ok: false,
      reason: "UNAUTHENTICATED",
      redirectTo: "/signin",
    });
    expect(
      evaluateActorEligibility(makeActor({ mergedIntoId: "survivor-1" })),
    ).toMatchObject({
      ok: false,
      reason: "UNAUTHENTICATED",
      redirectTo: "/signin",
    });
    expect(
      evaluateActorEligibility(makeActor({ recoveryVoidedAt: new Date() })),
    ).toMatchObject({
      ok: false,
      reason: "UNAUTHENTICATED",
      redirectTo: "/signin",
    });
  });

  it("redirects suspended accounts to /suspended before onboarding checks", () => {
    expect(
      evaluateActorEligibility(
        makeActor({
          suspendedAt: new Date(),
          emailVerifiedAt: null,
          mustChangePassword: true,
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: "SUSPENDED",
      redirectTo: "/suspended",
    });
  });

  it("enforces email verification and password completion by default", () => {
    expect(
      evaluateActorEligibility(makeActor({ emailVerifiedAt: null })),
    ).toMatchObject({
      ok: false,
      reason: "ONBOARDING_REQUIRED",
      redirectTo: "/onboarding/email",
    });
    expect(
      evaluateActorEligibility(makeActor({ mustChangePassword: true })),
    ).toMatchObject({
      ok: false,
      reason: "ONBOARDING_REQUIRED",
      redirectTo: "/onboarding/email",
    });
  });

  it("blocks management-linked ARCHIVED tutors while preserving pure ARCHIVED tutors", () => {
    const adminArchived = evaluateActorEligibility(
      makeActor({
        role: "ADMIN",
        tutorId: "tutor-1",
        tutor: { id: "tutor-1", status: "ARCHIVED" },
      }),
      { requireTutorWorkspace: true },
    );
    expect(adminArchived).toMatchObject({
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: "/admin",
    });

    const coordinatorArchived = evaluateActorEligibility(
      makeActor({
        role: "COORDINATOR",
        tutorId: "tutor-1",
        tutor: { id: "tutor-1", status: "ARCHIVED" },
      }),
      { requireTutorWorkspace: true },
    );
    expect(coordinatorArchived).toMatchObject({
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: "/admin",
    });

    const pureArchivedTutor = evaluateActorEligibility(
      makeActor({
        role: "TUTOR",
        tutorId: "tutor-1",
        tutor: { id: "tutor-1", status: "ARCHIVED" },
      }),
      { requireTutorWorkspace: true },
    );
    expect(pureArchivedTutor).toMatchObject({
      ok: true,
      liveTutorId: "tutor-1",
    });
  });

  it("blocks revoked tutor access and VIEWERs from tutor workspace", () => {
    expect(
      evaluateActorEligibility(
        makeActor({
          role: "ADMIN",
          tutorId: "tutor-1",
          tutorAccessRevoked: true,
          tutor: { id: "tutor-1", status: "ACTIVE" },
        }),
        { requireTutorWorkspace: true },
      ),
    ).toMatchObject({
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: "/admin",
    });

    expect(
      evaluateActorEligibility(
        makeActor({
          role: "VIEWER",
          tutorId: "tutor-1",
          tutor: { id: "tutor-1", status: "ACTIVE" },
        }),
        { requireTutorWorkspace: true },
      ),
    ).toMatchObject({
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: "/admin",
    });
  });

  it("enforces management write eligibility (blocking VIEWER and departed observers)", () => {
    expect(
      evaluateActorEligibility(makeActor({ role: "ADMIN" }), {
        requireManagementWrite: true,
      }).ok,
    ).toBe(true);
    expect(
      evaluateActorEligibility(makeActor({ role: "VIEWER" }), {
        requireManagementWrite: true,
      }).ok,
    ).toBe(false);
    expect(
      evaluateActorEligibility(
        makeActor({
          role: "STUDENT",
          schoolDeparture: {
            reason: "GRADUATED",
            observerRevoked: false,
            tutorDerived: false,
          },
        }),
        { requireManagementWrite: true },
      ).ok,
    ).toBe(false);
  });

  it("enforces message manager and supervisor checks", () => {
    expect(
      evaluateActorEligibility(makeActor({ role: "COORDINATOR" }), {
        requireMessageManager: true,
      }).ok,
    ).toBe(true);
    expect(
      evaluateActorEligibility(makeActor({ role: "COORDINATOR" }), {
        requireMessageSupervisor: true,
      }),
    ).toMatchObject({
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: "/messages",
    });
    expect(
      evaluateActorEligibility(makeActor({ role: "ADMIN" }), {
        requireMessageSupervisor: true,
      }).ok,
    ).toBe(true);
  });

  it("enforces requireManagementRead across staff, observers, and non-management roles", () => {
    expect(
      evaluateActorEligibility(makeActor({ role: "ADMIN" }), {
        requireManagementRead: true,
      }).ok,
    ).toBe(true);
    expect(
      evaluateActorEligibility(makeActor({ role: "VIEWER" }), {
        requireManagementRead: true,
      }).ok,
    ).toBe(true);
    expect(
      evaluateActorEligibility(makeActor({ role: "TUTOR" }), {
        requireManagementRead: true,
      }),
    ).toMatchObject({
      ok: false,
      reason: "FORBIDDEN",
      redirectTo: "/",
    });
    expect(
      evaluateActorEligibility(
        makeActor({ role: "ADMIN", emailVerifiedAt: null }),
        { requireManagementRead: true },
      ),
    ).toMatchObject({
      ok: false,
      reason: "ONBOARDING_REQUIRED",
      redirectTo: "/onboarding/email",
    });
    expect(
      evaluateActorEligibility(
        makeActor({ role: "VIEWER", suspendedAt: new Date() }),
        { requireManagementRead: true },
      ),
    ).toMatchObject({
      ok: false,
      reason: "SUSPENDED",
      redirectTo: "/suspended",
    });
  });
});

describe("page-guards Layer 3 (checkFreshActorEligibility)", () => {
  it("reads directly from the supplied DB client without React.cache", async () => {
    const findUnique = vi.fn(async () => makeActor({ role: "HEAD" }));
    const fakeDb = { user: { findUnique } } as unknown as DomainDb;
    const result = await checkFreshActorEligibility(fakeDb, "head-1", {
      allowedRoles: ["HEAD", "ADMIN"],
    });
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
  });
});
