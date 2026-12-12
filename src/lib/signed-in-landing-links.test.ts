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
  resolveSignedInLandingLinks,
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

    for (const role of ["HEAD", "ADMIN", "COORDINATOR", "VIEWER", "TUTOR", "STUDENT", "CREW"]) {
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
});
