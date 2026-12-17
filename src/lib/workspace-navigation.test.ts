import { describe, expect, it } from "vitest";
import {
  resolveWorkspaceNavigation,
  type WorkspaceNavLabels,
} from "./workspace-navigation";

const labels: WorkspaceNavLabels = {
  management: "Management",
  viewer: "Program Overview",
  tutor: "Tutor",
  tutee: "Tutee",
  crew: "Crew",
  translations: "Translations",
  programHome: "Program Home",
  helpCenter: "Help Center",
};

describe("resolveWorkspaceNavigation crew visibility (#1301)", () => {
  it("includes /patrol for non-departed ACTIVE and OPTED_OUT Crew members across standalone and dual roles", () => {
    for (const role of [
      "STUDENT",
      "TUTOR",
      "COORDINATOR",
      "ADMIN",
      "HEAD",
      "CREW",
    ]) {
      for (const crewStatus of ["ACTIVE", "OPTED_OUT"]) {
        const nav = resolveWorkspaceNavigation({
          account: { role, crewStatus },
          crewEnabled: true,
          currentArea: "home",
          labels,
        });
        expect(
          nav.items.find((item) => item.id === "crew"),
          `${role} ${crewStatus}`,
        ).toEqual({
          id: "crew",
          href: "/patrol",
          label: labels.crew,
          group: "workspaces",
        });
      }
    }
  });

  it("omits /patrol for departed role=CREW and departed dual-role Crew accounts", () => {
    for (const role of ["CREW", "STUDENT", "TUTOR", "ADMIN"]) {
      for (const crewStatus of ["ACTIVE", "OPTED_OUT", "INACTIVE", null]) {
        const nav = resolveWorkspaceNavigation({
          account: {
            role,
            crewStatus,
            schoolDeparture: {
              reason: "GRADUATED",
              observerRevoked: false,
              tutorDerived: false,
            },
          },
          crewEnabled: true,
          currentArea: "home",
          labels,
        });
        expect(
          nav.items.some((item) => item.id === "crew"),
          `departed ${role} (${String(crewStatus)})`,
        ).toBe(false);
      }
    }
  });

  it("omits /patrol for INACTIVE/null crewStatus, VIEWER role, and when the Crew module is disabled", () => {
    expect(
      resolveWorkspaceNavigation({
        account: { role: "CREW", crewStatus: "INACTIVE" },
        crewEnabled: true,
        currentArea: "home",
        labels,
      }).items.some((item) => item.id === "crew"),
    ).toBe(false);

    expect(
      resolveWorkspaceNavigation({
        account: { role: "CREW", crewStatus: null },
        crewEnabled: true,
        currentArea: "home",
        labels,
      }).items.some((item) => item.id === "crew"),
    ).toBe(false);

    expect(
      resolveWorkspaceNavigation({
        account: { role: "VIEWER", crewStatus: "OPTED_OUT" },
        crewEnabled: true,
        currentArea: "home",
        labels,
      }).items.some((item) => item.id === "crew"),
    ).toBe(false);

    expect(
      resolveWorkspaceNavigation({
        account: { role: "TUTOR", crewStatus: "OPTED_OUT" },
        crewEnabled: false,
        currentArea: "home",
        labels,
      }).items.some((item) => item.id === "crew"),
    ).toBe(false);
  });
});
