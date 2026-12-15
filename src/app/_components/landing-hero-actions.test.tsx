/** @vitest-environment jsdom */
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  LandingHeroActions,
  LandingInfoBand,
  type LandingHeroInfoItem,
} from "./landing-hero-actions";

afterEach(cleanup);

const baseInfoItems: LandingHeroInfoItem[] = [
  { href: "/about", label: "About the Program", lang: "en" },
  { href: "/help", label: "Help Center" },
  { href: "/privacy", label: "Privacy Policy", lang: "en" },
  { href: "/p/schedule-guide", label: "Schedule Guide", lang: "zh" },
];

describe("LandingHeroActions & LandingInfoBand", () => {
  it("renders natural-width hero buttons, guest Sign In, Program Information links with fallback langs, and Viewer row", () => {
    render(
      <>
        <LandingHeroActions
          primary={{
            href: "/tutee",
            label: "Request a Tutor",
            tone: "primary",
            kind: "join",
          }}
          secondary={[
            {
              href: "/tutor",
              label: "Become a Tutor",
              tone: "secondary",
              kind: "join",
            },
            {
              href: "/crew",
              label: "Join the Crew",
              tone: "secondary",
              kind: "join",
            },
          ]}
          signInAction={{
            href: "/signin",
            label: "Sign In",
            tone: "secondary",
            kind: "signin",
          }}
          returningMemberLabel="Already have an account?"
        />
        <LandingInfoBand
          infoItems={baseInfoItems}
          viewerAction={{
            href: "/viewer",
            label: "Follow the Program",
            description: "For faculty, parents & college staff",
            tone: "primary",
            kind: "viewer",
          }}
          programInfoLabel="Program Information"
          infoNavLabel="Access Program Information"
        />
      </>,
    );

    const requestLink = screen.getByRole("link", { name: "Request a Tutor" });
    const tutorLink = screen.getByRole("link", { name: "Become a Tutor" });
    const crewLink = screen.getByRole("link", { name: "Join the Crew" });
    const signInLink = screen.getByRole("link", { name: "Sign In" });

    expect(requestLink.getAttribute("href")).toBe("/tutee");
    expect(tutorLink.getAttribute("href")).toBe("/tutor");
    expect(crewLink.getAttribute("href")).toBe("/crew");
    expect(signInLink.getAttribute("href")).toBe("/signin");

    // No forced full-width stretching on hero action buttons.
    for (const link of [requestLink, tutorLink, crewLink, signInLink]) {
      expect(link.classList.contains("w-full")).toBe(false);
    }

    const infoNav = screen.getByRole("navigation", {
      name: "Access Program Information",
    });
    expect(within(infoNav).getByText("Program Information")).toBeTruthy();
    expect(
      within(infoNav)
        .getByRole("link", { name: "About the Program" })
        .getAttribute("lang"),
    ).toBe("en");
    expect(
      within(infoNav)
        .getByRole("link", { name: "Help Center" })
        .getAttribute("lang"),
    ).toBeNull();
    expect(
      within(infoNav)
        .getByRole("link", { name: "Privacy Policy" })
        .getAttribute("href"),
    ).toBe("/privacy");
    expect(
      within(infoNav)
        .getByRole("link", { name: "Schedule Guide" })
        .getAttribute("lang"),
    ).toBe("zh");

    expect(
      screen.getByText("For faculty, parents & college staff"),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Follow the Program" })
        .getAttribute("href"),
    ).toBe("/viewer");
  });

  it("omits guest Sign In and Viewer rows when signed in while keeping Program Information", () => {
    const { container } = render(
      <>
        <LandingHeroActions
          centered={false}
          primary={{
            href: "/admin",
            label: "Enter Admin Area",
            tone: "primary",
            kind: "workspace",
          }}
          secondary={[
            {
              href: "/tutee",
              label: "Request a Tutor",
              tone: "secondary",
              kind: "join",
            },
          ]}
          signInAction={null}
          returningMemberLabel="Already have an account?"
        />
        <LandingInfoBand
          infoItems={baseInfoItems}
          viewerAction={null}
          programInfoLabel="Program Information"
          infoNavLabel="Access Program Information"
        />
      </>,
    );

    expect(container.querySelector(".justify-start")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Sign In" })).toBeNull();
    expect(
      screen.queryByRole("link", { name: "Follow the Program" }),
    ).toBeNull();
    expect(
      screen
        .getByRole("link", { name: "Enter Admin Area" })
        .getAttribute("href"),
    ).toBe("/admin");
    expect(
      screen.getByRole("navigation", { name: "Access Program Information" }),
    ).toBeTruthy();
  });

  it("returns null from LandingInfoBand when both infoItems and viewerAction are empty", () => {
    const { container } = render(
      <LandingInfoBand
        infoItems={[]}
        viewerAction={null}
        programInfoLabel="Program Information"
        infoNavLabel="Access Program Information"
      />,
    );
    expect(container.firstChild).toBeNull();
  });
});
