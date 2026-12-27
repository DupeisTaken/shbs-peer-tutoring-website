import { describe, expect, it, vi } from "vitest";
import { signedInSurveyAnswersInput } from "~/lib/student-signup";
import {
  getSignedInCrewStatus,
  signedInCrewApplicationInput,
} from "~/server/crew/signup";
import {
  canonicalAccountDisplayName,
  resolveSignedInAccountPrefills,
  resolveSignedInSignupAccount,
  signedInAccountIdentityFields,
  signedInWorkspaceHref,
  type SignedInSignupUser,
} from "./signed-in-signup";

function makeDb(user: unknown) {
  return {
    user: {
      findUnique: vi.fn().mockResolvedValue(user),
    },
  } as unknown as Parameters<typeof resolveSignedInSignupAccount>[0];
}

const baseUser = {
  id: "u1",
  email: "Student@Example.Test",
  emailLocale: "en",
  name: "Alex Student",
  firstName: "Alex",
  lastName: "Student",
  preferredName: null,
  legacyName: null,
  alternativeNames: null,
  role: "STUDENT" as const,
  username: "astudent",
  passwordHash: "hashed",
  emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
  mustChangePassword: false,
  suspendedAt: null,
  mergedIntoId: null,
  recoveryVoidedAt: null,
  tutorId: null,
  tutorAccessRevoked: false,
  crewStatus: null,
  tuteeMember: false,
  studentId: null,
  profileVersion: 1,
  sessionVersion: 1,
  tutor: null,
  schoolDeparture: null,
  academicProfile: { gradeLevel: 10, status: "REPORTED" },
  emails: [{ email: "Alias@Example.Test" }],
};

describe("resolveSignedInSignupAccount", () => {
  it("returns ready account with normalized primary and verified secondary emails", async () => {
    const resolved = await resolveSignedInSignupAccount(makeDb(baseUser), "u1");
    expect(resolved).toMatchObject({
      ready: true,
      needsOnboarding: false,
      verifiedEmails: ["student@example.test", "alias@example.test"],
    });
  });

  it("marks unverified or mustChangePassword accounts as needing onboarding", async () => {
    for (const patch of [
      { emailVerifiedAt: null },
      { passwordHash: null },
      { mustChangePassword: true },
    ]) {
      const resolved = await resolveSignedInSignupAccount(
        makeDb({ ...baseUser, ...patch }),
        "u1",
      );
      expect(resolved).toEqual({
        ready: false,
        needsOnboarding: true,
        userId: "u1",
        email: baseUser.email,
      });
    }
  });

  it("returns null for missing, suspended, merged, or recovery-voided accounts", async () => {
    for (const candidate of [
      null,
      { ...baseUser, suspendedAt: new Date() },
      { ...baseUser, mergedIntoId: "other" },
      { ...baseUser, recoveryVoidedAt: new Date() },
    ]) {
      expect(
        await resolveSignedInSignupAccount(makeDb(candidate), "u1"),
      ).toBeNull();
    }
  });
});

describe("canonicalAccountDisplayName and signedInWorkspaceHref", () => {
  it("falls back cleanly from explicit name to composed parts to username to email", () => {
    expect(
      canonicalAccountDisplayName({
        name: "Alex Student",
        email: "alex@example.test",
      }),
    ).toBe("Alex Student");
    expect(
      canonicalAccountDisplayName({
        name: " ",
        firstName: "Alex",
        lastName: "Lin",
        email: "alex@example.test",
      }),
    ).toBe("Alex Lin");
    expect(
      canonicalAccountDisplayName({
        name: null,
        username: "alin",
        email: "alex@example.test",
      }),
    ).toBe("alin");
    expect(
      canonicalAccountDisplayName({
        name: null,
        username: null,
        email: "alex@example.test",
      }),
    ).toBe("alex@example.test");
  });

  it("routes signed-in users to their primary workspace", () => {
    expect(
      signedInWorkspaceHref({
        role: "VIEWER",
        tutorId: null,
        crewStatus: null,
        tuteeMember: false,
      }),
    ).toBe("/admin");
    expect(
      signedInWorkspaceHref({
        role: "TUTOR",
        tutorId: "t1",
        crewStatus: null,
        tuteeMember: false,
      }),
    ).toBe("/dashboard");
    expect(
      signedInWorkspaceHref({
        role: "CREW",
        tutorId: null,
        crewStatus: "ACTIVE",
        tuteeMember: false,
      }),
    ).toBe("/patrol");
    expect(
      signedInWorkspaceHref({
        role: "CREW",
        tutorId: null,
        crewStatus: "OPTED_OUT",
        tuteeMember: false,
      }),
    ).toBe("/patrol");
    expect(
      signedInWorkspaceHref({
        role: "CREW",
        tutorId: null,
        crewStatus: "OPTED_OUT",
        tuteeMember: false,
        schoolDeparture: { reason: "GRADUATED" },
      }),
    ).toBe("/");
    expect(
      signedInWorkspaceHref({
        role: "STUDENT",
        tutorId: null,
        crewStatus: null,
        tuteeMember: true,
      }),
    ).toBe("/student");
    expect(
      signedInWorkspaceHref({
        role: "STUDENT",
        tutorId: null,
        crewStatus: null,
        tuteeMember: false,
      }),
    ).toBe("/");
  });
});

describe("Signed-in signup schemas omit email and name fields", () => {
  it("accepts signed-in tutee answers without email or name fields", () => {
    const parsed = signedInSurveyAnswersInput.parse({
      expectedTermId: "q1",
      firstChoiceId: "math",
      agreed: true,
      policyRevision: "r1",
    });
    expect(parsed).toMatchObject({
      expectedTermId: "q1",
      firstChoiceId: "math",
      agreed: true,
      policyRevision: "r1",
      slotIds: [],
    });
    expect("email" in parsed).toBe(false);
  });

  it("accepts signed-in crew answers without email or name fields", () => {
    const parsed = signedInCrewApplicationInput.parse({
      gradeLevel: 10,
      message: "Happy to help",
    });
    expect(parsed).toEqual({ gradeLevel: 10, message: "Happy to help" });
    expect("email" in parsed).toBe(false);
  });
});

describe("signedInAccountIdentityFields and resolveSignedInAccountPrefills", () => {
  it("returns structured identity fields with canonical display name", () => {
    expect(
      signedInAccountIdentityFields(baseUser as unknown as SignedInSignupUser),
    ).toEqual({
      name: "Alex Student",
      firstName: "Alex",
      lastName: "Student",
      preferredName: null,
      alternativeNames: null,
      legacyName: null,
      email: "Student@Example.Test",
    });
  });

  it("prefers newest owned tutee active slots and falls back to tutor availability", async () => {
    const db = {
      tutee: {
        findMany: vi.fn().mockResolvedValue([
          {
            phone: "555-1234",
            preferredContact: "WeChat: alex",
            availabilities: [{ slotId: "inactive-slot" }, { slotId: "slot-2" }],
          },
        ]),
      },
      tutorApplication: { findFirst: vi.fn().mockResolvedValue(null) },
      crewApplication: { findFirst: vi.fn().mockResolvedValue(null) },
      tutorAvailability: {
        findMany: vi.fn().mockResolvedValue([{ slotId: "slot-1" }]),
      },
    } as unknown as Parameters<typeof resolveSignedInAccountPrefills>[0];

    const fromTutee = await resolveSignedInAccountPrefills(
      db,
      { ...baseUser, tutorId: "tutor-1" } as unknown as SignedInSignupUser,
      ["student@example.test"],
      ["tutee-1"],
      ["slot-1", "slot-2"],
    );
    expect(fromTutee).toEqual({
      phone: "555-1234",
      preferredContact: "WeChat: alex",
      accountSlotIds: ["slot-2"],
    });

    (
      db.tutee.findMany as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce([]);
    (
      db.tutorApplication.findFirst as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({ preferredContact: "Email after 3pm" });
    const fromTutor = await resolveSignedInAccountPrefills(
      db,
      { ...baseUser, tutorId: "tutor-1" } as unknown as SignedInSignupUser,
      ["student@example.test"],
      [],
      ["slot-1", "slot-2"],
    );
    expect(fromTutor).toEqual({
      phone: null,
      preferredContact: "Email after 3pm",
      accountSlotIds: ["slot-1"],
    });
  });

  it("does not short-circuit on whitespace-only tutor preferredContact and falls back to crew or null (#1218)", async () => {
    const db = {
      tutee: { findMany: vi.fn().mockResolvedValue([]) },
      tutorApplication: {
        findFirst: vi.fn().mockResolvedValue({ preferredContact: "   " }),
      },
      crewApplication: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ preferredContact: "  Teams: alex  " }),
      },
      tutorAvailability: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as Parameters<typeof resolveSignedInAccountPrefills>[0];

    const fromCrew = await resolveSignedInAccountPrefills(
      db,
      { ...baseUser, tutorId: "tutor-1" } as unknown as SignedInSignupUser,
      ["student@example.test"],
      [],
    );
    expect(fromCrew.preferredContact).toBe("Teams: alex");

    (
      db.crewApplication.findFirst as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({ preferredContact: "   " });
    const allBlank = await resolveSignedInAccountPrefills(
      db,
      { ...baseUser, tutorId: "tutor-1" } as unknown as SignedInSignupUser,
      ["student@example.test"],
      [],
    );
    expect(allBlank.preferredContact).toBeNull();
  });

  it("never queries unverified public TutorApplication rows by email alone and scopes tutor prefill to proven tutorId ownership (#1265)", async () => {
    const tutorAppFindFirst = vi.fn().mockResolvedValue({
      preferredContact: "Spoofed public contact",
    });
    const db = {
      tutee: { findMany: vi.fn().mockResolvedValue([]) },
      tutorApplication: { findFirst: tutorAppFindFirst },
      crewApplication: { findFirst: vi.fn().mockResolvedValue(null) },
      tutorAvailability: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as Parameters<typeof resolveSignedInAccountPrefills>[0];

    const withoutTutor = await resolveSignedInAccountPrefills(
      db,
      { ...baseUser, tutorId: null } as unknown as SignedInSignupUser,
      ["student@example.test"],
      [],
    );
    expect(withoutTutor.preferredContact).toBeNull();
    expect(tutorAppFindFirst).not.toHaveBeenCalled();

    const withTutor = await resolveSignedInAccountPrefills(
      db,
      { ...baseUser, tutorId: "tutor-42" } as unknown as SignedInSignupUser,
      ["student@example.test"],
      [],
    );
    expect(withTutor.preferredContact).toBe("Spoofed public contact");
    expect(tutorAppFindFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          { requestedTutorId: "tutor-42" },
          { promotedTutorId: "tutor-42", status: "ACCEPTED" },
        ],
        invalidatedAt: null,
        preferredContact: { not: null },
      },
      orderBy: { createdAt: "desc" },
      select: { preferredContact: true },
    });
  });
});

describe("getSignedInCrewStatus departure and participation gating (#1301)", () => {
  function makeCrewStatusDb(user: unknown) {
    return {
      programFeature: {
        findMany: vi.fn().mockResolvedValue([{ key: "CREW", enabled: true }]),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue(user),
        findMany: vi.fn().mockResolvedValue([]),
      },
      crewApplication: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      tutee: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      retiredHistoryOwnership: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      studentProfileOwnership: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutorApplication: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      tutorAvailability: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    } as unknown as Parameters<typeof getSignedInCrewStatus>[0];
  }

  it("selects schoolDeparture and reports departed=true, canParticipate=false for departed OPTED_OUT and ACTIVE accounts", async () => {
    for (const crewStatus of ["OPTED_OUT", "ACTIVE"] as const) {
      const db = makeCrewStatusDb({
        ...baseUser,
        role: "CREW",
        crewStatus,
        schoolDeparture: {
          reason: "GRADUATED",
          observerRevoked: false,
          tutorDerived: false,
        },
      });
      const status = await getSignedInCrewStatus(db, "u1");
      expect(status).toMatchObject({
        ready: true,
        crewStatus,
        departed: true,
        canParticipate: false,
      });
      const findUniqueCall = (
        db.user.findUnique as ReturnType<typeof vi.fn>
      ).mock.calls[0]?.[0] as { select?: Record<string, unknown> };
      expect(findUniqueCall?.select).toHaveProperty("schoolDeparture");
    }
  });

  it("reports departed=false, canParticipate=true for non-departed OPTED_OUT Crew and canParticipate=false for VIEWER", async () => {
    const optedOut = await getSignedInCrewStatus(
      makeCrewStatusDb({
        ...baseUser,
        role: "TUTOR",
        crewStatus: "OPTED_OUT",
        schoolDeparture: null,
      }),
      "u1",
    );
    expect(optedOut).toMatchObject({
      ready: true,
      crewStatus: "OPTED_OUT",
      departed: false,
      canParticipate: true,
    });

    const viewer = await getSignedInCrewStatus(
      makeCrewStatusDb({
        ...baseUser,
        role: "VIEWER",
        crewStatus: "OPTED_OUT",
        schoolDeparture: null,
      }),
      "u1",
    );
    expect(viewer).toMatchObject({
      ready: true,
      crewStatus: "OPTED_OUT",
      departed: false,
      canParticipate: false,
    });
  });
});
