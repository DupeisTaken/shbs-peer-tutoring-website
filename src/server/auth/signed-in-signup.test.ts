import { describe, expect, it, vi } from "vitest";
import { signedInSurveyAnswersInput } from "~/lib/student-signup";
import { signedInCrewApplicationInput } from "~/server/crew/signup";
import {
  canonicalAccountDisplayName,
  resolveSignedInSignupAccount,
  signedInWorkspaceHref,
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
