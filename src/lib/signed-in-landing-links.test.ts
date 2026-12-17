import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as PortalAccessModule from "~/lib/portal-access";

const mocks = vi.hoisted(() => ({
  portalAccess: vi.fn<typeof PortalAccessModule.portalAccess>(),
}));

vi.mock("~/lib/portal-access", async (importOriginal) => {
  const actual = await importOriginal<typeof PortalAccessModule>();
  mocks.portalAccess.mockImplementation(actual.portalAccess);
  return {
    ...actual,
    portalAccess: mocks.portalAccess,
  };
});

import {
  resolveLandingHeroCtas,
  resolveSignedInLandingLinks,
  type LandingHeroLabels,
  type SignedInLandingAccount,
  type SignedInLandingLinkLabels,
} from "./signed-in-landing-links";

const labels: SignedInLandingLinkLabels = {
  enterTutor: "Enter Tutor",
  enterTutee: "Enter Tutee",
  enterCrew: "Enter Crew",
  enterAdmin: "Enter Admin",
  enterOverview: "Enter Overview",
  enterTranslations: "Enter Translations",
};

const fullPrivilegedStaff: SignedInLandingAccount = {
  role: "HEAD",
  suspendedAt: null,
  mergedIntoId: null,
  recoveryVoidedAt: null,
  studentId: "student-1",
  tuteeMember: true,
  crewStatus: "ACTIVE",
  tutorId: "tutor-1",
  tutorAccessRevoked: false,
  canTranslate: true,
  schoolDeparture: null,
  tutor: { status: "ACTIVE" },
};

beforeEach(async () => {
  const actual = await vi.importActual<typeof PortalAccessModule>(
    "~/lib/portal-access",
  );
  mocks.portalAccess.mockReset().mockImplementation(actual.portalAccess);
});

describe("resolveSignedInLandingLinks", () => {
  it("returns empty map for signed-out, suspended, merged, and recovery-voided accounts", () => {
    const voidedAt = new Date("2026-06-01T00:00:00Z");

    expect(
      resolveSignedInLandingLinks({
        account: null,
        crewEnabled: true,
        labels,
      }),
    ).toEqual({ byPath: {} });

    expect(
      resolveSignedInLandingLinks({
        account: undefined,
        crewEnabled: true,
        labels,
      }),
    ).toEqual({ byPath: {} });

    expect(
      resolveSignedInLandingLinks({
        account: { ...fullPrivilegedStaff, suspendedAt: voidedAt },
        crewEnabled: true,
        labels,
      }),
    ).toEqual({ byPath: {} });

    expect(
      resolveSignedInLandingLinks({
        account: { ...fullPrivilegedStaff, mergedIntoId: "survivor-1" },
        crewEnabled: true,
        labels,
      }),
    ).toEqual({ byPath: {} });

    for (const role of [
      "HEAD",
      "ADMIN",
      "COORDINATOR",
      "VIEWER",
      "TUTOR",
      "STUDENT",
      "CREW",
    ]) {
      expect(
        resolveSignedInLandingLinks({
          account: {
            ...fullPrivilegedStaff,
            role,
            recoveryVoidedAt: voidedAt,
          },
          crewEnabled: true,
          labels,
        }),
      ).toEqual({ byPath: {} });
    }
  });

  it("gates primary /signin -> /admin rewrite on portalAccess.canReadManagement", () => {
    // Active elevated staff receives Enter Admin.
    for (const role of ["HEAD", "ADMIN", "COORDINATOR"]) {
      const map = resolveSignedInLandingLinks({
        account: { role, recoveryVoidedAt: null },
        crewEnabled: true,
        labels,
      });
      expect(map.byPath["/viewer"]).toEqual({
        href: "/admin",
        label: labels.enterAdmin,
      });
      expect(map.byPath["/signin"]).toEqual({
        href: "/admin",
        label: labels.enterAdmin,
      });
    }

    // Active observer receives Enter Overview.
    const viewerMap = resolveSignedInLandingLinks({
      account: { role: "VIEWER", recoveryVoidedAt: null },
      crewEnabled: true,
      labels,
    });
    expect(viewerMap.byPath["/viewer"]).toEqual({
      href: "/admin",
      label: labels.enterOverview,
    });
    expect(viewerMap.byPath["/signin"]).toEqual({
      href: "/admin",
      label: labels.enterOverview,
    });

    // Departed observer whose observation was revoked does not receive /admin on /signin.
    const revokedObserverMap = resolveSignedInLandingLinks({
      account: {
        role: "STUDENT",
        recoveryVoidedAt: null,
        schoolDeparture: {
          reason: "GRADUATED",
          observerRevoked: true,
          tutorDerived: false,
        },
      },
      crewEnabled: true,
      labels,
    });
    expect(revokedObserverMap.byPath["/viewer"]).toBeUndefined();
    expect(revokedObserverMap.byPath["/signin"]).toEqual({
      href: "/student",
      label: labels.enterTutee,
    });
  });

  it("does not rewrite /signin to /admin for staff roles when access.canReadManagement is false", () => {
    mocks.portalAccess.mockReturnValue({
      departed: false,
      canReadManagement: false,
      managementReadOnly: false,
      maskManagementData: false,
      canParticipate: true,
    });

    const staffOnly = resolveSignedInLandingLinks({
      account: {
        role: "ADMIN",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
      crewEnabled: false,
      labels,
    });
    expect(staffOnly.byPath["/viewer"]).toBeUndefined();
    expect(staffOnly.byPath["/signin"]).toEqual({
      href: "/localization",
      label: labels.enterTranslations,
    });

    const staffWithTutor = resolveSignedInLandingLinks({
      account: {
        role: "COORDINATOR",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        tutor: { status: "ACTIVE" },
      },
      crewEnabled: false,
      labels,
    });
    expect(staffWithTutor.byPath["/viewer"]).toBeUndefined();
    expect(staffWithTutor.byPath["/signin"]).toEqual({
      href: "/dashboard",
      label: labels.enterTutor,
    });
  });

  it("maps /crew to /patrol for opted-out non-departed Crew members and suppresses /patrol for departed, inactive, or Viewer accounts (#1301)", () => {
    for (const role of [
      "STUDENT",
      "TUTOR",
      "COORDINATOR",
      "ADMIN",
      "HEAD",
      "CREW",
    ]) {
      const optedOut = resolveSignedInLandingLinks({
        account: { role, crewStatus: "OPTED_OUT" },
        crewEnabled: true,
        labels,
      });
      expect(optedOut.byPath["/crew"], `${role} OPTED_OUT`).toEqual({
        href: "/patrol",
        label: labels.enterCrew,
      });
    }

    // Departed role=CREW accounts (whether INACTIVE, OPTED_OUT, ACTIVE, or null) never keep stale /patrol links.
    for (const crewStatus of ["INACTIVE", "OPTED_OUT", "ACTIVE", null]) {
      const departedCrew = resolveSignedInLandingLinks({
        account: {
          role: "CREW",
          crewStatus,
          schoolDeparture: {
            reason: "GRADUATED",
            observerRevoked: false,
            tutorDerived: false,
          },
        },
        crewEnabled: true,
        labels,
      });
      expect(
        departedCrew.byPath["/crew"],
        `departed CREW (${String(crewStatus)})`,
      ).toBeUndefined();
      expect(departedCrew.departed).toBe(true);
    }

    // Non-departed INACTIVE or null crewStatus on role=CREW matches dual-role accounts (no /patrol link).
    for (const crewStatus of ["INACTIVE", null]) {
      const inactiveCrew = resolveSignedInLandingLinks({
        account: { role: "CREW", crewStatus },
        crewEnabled: true,
        labels,
      });
      expect(inactiveCrew.byPath["/crew"]).toBeUndefined();
    }

    // VIEWER accounts never receive /patrol even with synthetic crewStatus.
    for (const crewStatus of ["ACTIVE", "OPTED_OUT"]) {
      const viewer = resolveSignedInLandingLinks({
        account: { role: "VIEWER", crewStatus },
        crewEnabled: true,
        labels,
      });
      expect(viewer.byPath["/crew"]).toBeUndefined();
    }
  });
});

describe("resolveLandingHeroCtas", () => {
  const heroLabels: LandingHeroLabels = {
    requestTutor: "Request a Tutor",
    becomeTutor: "Become a Tutor",
    becomeCrew: "Join the Crew",
    viewerSignup: "Follow the Program",
    viewerSignupHelp: "Faculty, parents & college staff",
    signIn: "Sign In",
  };

  it("handles all guest CREW x VIEWER_SIGNUP feature permutations cleanly", () => {
    const bothOn = resolveLandingHeroCtas({
      signedInLinks: undefined,
      crewEnabled: true,
      viewerSignupEnabled: true,
      labels: heroLabels,
    });
    expect(bothOn.isSignedIn).toBe(false);
    expect(bothOn.primary).toEqual({
      href: "/tutee",
      label: "Request a Tutor",
      tone: "primary",
      kind: "join",
    });
    expect(bothOn.secondary.map((a) => a.href)).toEqual(["/tutor", "/crew"]);
    expect(bothOn.signInAction?.href).toBe("/signin");
    expect(bothOn.viewerAction).toEqual({
      href: "/viewer",
      label: "Follow the Program",
      description: "Faculty, parents & college staff",
      tone: "primary",
      kind: "viewer",
    });

    const crewOff = resolveLandingHeroCtas({
      signedInLinks: null,
      crewEnabled: false,
      viewerSignupEnabled: true,
      labels: heroLabels,
    });
    expect(crewOff.secondary.map((a) => a.href)).toEqual(["/tutor"]);
    expect(crewOff.viewerAction?.href).toBe("/viewer");
    expect(crewOff.signInAction?.href).toBe("/signin");

    const viewerOff = resolveLandingHeroCtas({
      signedInLinks: undefined,
      crewEnabled: true,
      viewerSignupEnabled: false,
      labels: heroLabels,
    });
    expect(viewerOff.secondary.map((a) => a.href)).toEqual(["/tutor", "/crew"]);
    expect(viewerOff.viewerAction).toBeNull();
    expect(viewerOff.signInAction?.href).toBe("/signin");

    const bothOff = resolveLandingHeroCtas({
      signedInLinks: undefined,
      crewEnabled: false,
      viewerSignupEnabled: false,
      labels: heroLabels,
    });
    expect(bothOff.secondary.map((a) => a.href)).toEqual(["/tutor"]);
    expect(bothOff.viewerAction).toBeNull();
    expect(bothOff.signInAction?.href).toBe("/signin");
  });

  it("deduplicates workspaces, suppresses /signin and /viewer, and promotes primary workspace for signed-in accounts", () => {
    const cases: {
      name: string;
      account: SignedInLandingAccount;
      crewEnabled: boolean;
      viewerSignupEnabled: boolean;
      expectedPrimaryHref: string;
      expectedSecondaryHrefs: string[];
    }[] = [
      {
        name: "Tutee-only",
        account: { role: "STUDENT", tuteeMember: true },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/student",
        expectedSecondaryHrefs: ["/tutor", "/crew"],
      },
      {
        name: "Tutor-only",
        account: { role: "TUTOR", tutorId: "t-1", tutor: { status: "ACTIVE" } },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/dashboard",
        expectedSecondaryHrefs: ["/tutee", "/crew"],
      },
      {
        name: "Crew-only with CREW=true",
        account: { role: "CREW", crewStatus: "ACTIVE" },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/patrol",
        expectedSecondaryHrefs: ["/tutee", "/tutor"],
      },
      {
        name: "Crew-only with CREW=false (no /signin or /patrol loop)",
        account: { role: "CREW", crewStatus: "ACTIVE" },
        crewEnabled: false,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/tutee",
        expectedSecondaryHrefs: ["/tutor"],
      },
      {
        name: "Tutor + Crew",
        account: {
          role: "TUTOR",
          tutorId: "t-1",
          tutor: { status: "ACTIVE" },
          crewStatus: "ACTIVE",
        },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/dashboard",
        expectedSecondaryHrefs: ["/patrol", "/tutee"],
      },
      {
        name: "Admin with VIEWER_SIGNUP=false still gets /admin",
        account: { role: "ADMIN" },
        crewEnabled: true,
        viewerSignupEnabled: false,
        expectedPrimaryHref: "/admin",
        expectedSecondaryHrefs: ["/tutee", "/tutor", "/crew"],
      },
      {
        name: "Viewer with VIEWER_SIGNUP=false gets /admin overview only and hides join portals",
        account: { role: "VIEWER" },
        crewEnabled: false,
        viewerSignupEnabled: false,
        expectedPrimaryHref: "/admin",
        expectedSecondaryHrefs: [],
      },
      {
        name: "Viewer with VIEWER_SIGNUP=true gets /admin overview only and hides join portals",
        account: { role: "VIEWER" },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/admin",
        expectedSecondaryHrefs: [],
      },
      {
        name: "Full multi-role HEAD + Tutor + Tutee + Crew + Translator gets all 5 workspaces",
        account: fullPrivilegedStaff,
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/admin",
        expectedSecondaryHrefs: [
          "/dashboard",
          "/student",
          "/patrol",
          "/localization",
        ],
      },
      {
        name: "Tutor + assigned Translator gets /dashboard, /localization, and open joins",
        account: {
          role: "TUTOR",
          tutorId: "t-1",
          tutor: { status: "ACTIVE" },
          canTranslate: true,
        },
        crewEnabled: false,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/dashboard",
        expectedSecondaryHrefs: ["/localization", "/tutee"],
      },
      {
        name: "Departed tutor with active observer gets /admin, /dashboard, /student without join CTAs",
        account: {
          role: "TUTOR",
          tutorId: "t-1",
          tutor: { status: "GRADUATED" },
          tutorAccessRevoked: false,
          schoolDeparture: {
            reason: "GRADUATED",
            observerRevoked: false,
            tutorDerived: true,
          },
        },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/admin",
        expectedSecondaryHrefs: ["/dashboard", "/student"],
      },
      {
        name: "Departed tutor with revoked tutor access omits both /admin (tutor-derived) and /dashboard",
        account: {
          role: "TUTOR",
          tutorId: "t-1",
          tutor: { status: "GRADUATED" },
          tutorAccessRevoked: true,
          schoolDeparture: {
            reason: "GRADUATED",
            observerRevoked: false,
            tutorDerived: true,
          },
        },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/student",
        expectedSecondaryHrefs: [],
      },
      {
        name: "Translator-only gets /localization",
        account: { role: "STUDENT", canTranslate: true },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/localization",
        expectedSecondaryHrefs: ["/tutee", "/tutor", "/crew"],
      },
      {
        name: "Departed observer (active) gets /admin and /student without join CTAs",
        account: {
          role: "STUDENT",
          schoolDeparture: {
            reason: "GRADUATED",
            observerRevoked: false,
            tutorDerived: false,
          },
        },
        crewEnabled: true,
        viewerSignupEnabled: false,
        expectedPrimaryHref: "/admin",
        expectedSecondaryHrefs: ["/student"],
      },
      {
        name: "Departed observer (revoked) gets /student without /admin or join CTAs",
        account: {
          role: "STUDENT",
          schoolDeparture: {
            reason: "GRADUATED",
            observerRevoked: true,
            tutorDerived: false,
          },
        },
        crewEnabled: false,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/student",
        expectedSecondaryHrefs: [],
      },
      {
        name: "Bare signed-in account gets join links without /signin loop",
        account: { role: "STUDENT" },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/tutee",
        expectedSecondaryHrefs: ["/tutor", "/crew"],
      },
      {
        name: "Opted-out dual-role Tutor + Crew gets /patrol for reentry instead of /crew",
        account: {
          role: "TUTOR",
          tutorId: "t-1",
          tutor: { status: "ACTIVE" },
          crewStatus: "OPTED_OUT",
        },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/dashboard",
        expectedSecondaryHrefs: ["/patrol", "/tutee"],
      },
      {
        name: "Opted-out standalone Crew gets /patrol primary CTA for reentry",
        account: { role: "CREW", crewStatus: "OPTED_OUT" },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/patrol",
        expectedSecondaryHrefs: ["/tutee", "/tutor"],
      },
      {
        name: "Departed role=CREW with INACTIVE status omits stale /patrol link",
        account: {
          role: "CREW",
          crewStatus: "INACTIVE",
          schoolDeparture: {
            reason: "GRADUATED",
            observerRevoked: false,
            tutorDerived: false,
          },
        },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/admin",
        expectedSecondaryHrefs: ["/student"],
      },
      {
        name: "Departed role=CREW with OPTED_OUT status omits stale /patrol link",
        account: {
          role: "CREW",
          crewStatus: "OPTED_OUT",
          schoolDeparture: {
            reason: "TRANSFERRED",
            observerRevoked: true,
            tutorDerived: false,
          },
        },
        crewEnabled: true,
        viewerSignupEnabled: true,
        expectedPrimaryHref: "/student",
        expectedSecondaryHrefs: [],
      },
    ];

    for (const tc of cases) {
      const signedInLinks = resolveSignedInLandingLinks({
        account: tc.account,
        crewEnabled: tc.crewEnabled,
        labels,
      });
      const result = resolveLandingHeroCtas({
        signedInLinks,
        crewEnabled: tc.crewEnabled,
        viewerSignupEnabled: tc.viewerSignupEnabled,
        labels: heroLabels,
      });

      expect(result.isSignedIn, tc.name).toBe(true);
      expect(result.signInAction, tc.name).toBeNull();
      expect(result.viewerAction, tc.name).toBeNull();
      expect(result.primary.href, tc.name).toBe(tc.expectedPrimaryHref);
      expect(result.primary.tone, tc.name).toBe("primary");
      expect(
        result.secondary.map((a) => a.href),
        tc.name,
      ).toEqual(tc.expectedSecondaryHrefs);

      const allHrefs = [
        result.primary.href,
        ...result.secondary.map((a) => a.href),
      ];
      expect(new Set(allHrefs).size, tc.name).toBe(allHrefs.length);
      expect(allHrefs, tc.name).not.toContain("/signin");
      expect(allHrefs, tc.name).not.toContain("/viewer");
      if (!tc.crewEnabled) {
        expect(allHrefs, tc.name).not.toContain("/crew");
        expect(allHrefs, tc.name).not.toContain("/patrol");
      }
    }
  });

  it("recovers safely if a malformed signedInLinks map points to forbidden or external URLs", () => {
    const result = resolveLandingHeroCtas({
      signedInLinks: {
        byPath: {
          "/tutee": { href: "/signin/?callbackUrl=/", label: "Bad Signin" },
          "/tutor": { href: "/VIEWER-SIGNUP/#top", label: "Bad Viewer" },
          "/crew": { href: "/patrol?tab=1", label: "Stale Patrol" },
          "/signin": { href: "/\\evil.example/phish", label: "Backslash" },
          "/viewer": { href: "/admin\u0000evil", label: "Control Char" },
        },
      },
      crewEnabled: false,
      viewerSignupEnabled: true,
      labels: heroLabels,
    });

    expect(result.isSignedIn).toBe(true);
    expect(result.signInAction).toBeNull();
    expect(result.viewerAction).toBeNull();
    expect(result.primary.href).toBe("/tutee");
    expect(result.secondary.map((a) => a.href)).toEqual(["/tutor"]);

    // Departed fallback with empty/sanitized map never emits /tutee.
    const departedEmpty = resolveLandingHeroCtas({
      signedInLinks: { byPath: {}, departed: true },
      crewEnabled: true,
      viewerSignupEnabled: true,
      labels: heroLabels,
    });
    expect(departedEmpty.primary.href).toBe("/history");
    expect(departedEmpty.primary.kind).toBe("workspace");
    expect(departedEmpty.secondary).toEqual([]);

    // Viewer fallback with empty/sanitized map never emits /tutee, /tutor, or /crew.
    const viewerEmpty = resolveLandingHeroCtas({
      signedInLinks: { byPath: {}, viewer: true },
      crewEnabled: true,
      viewerSignupEnabled: true,
      labels: heroLabels,
    });
    expect(viewerEmpty.primary.href).toBe("/admin");
    expect(viewerEmpty.primary.kind).toBe("workspace");
    expect(viewerEmpty.secondary).toEqual([]);
  });
});
