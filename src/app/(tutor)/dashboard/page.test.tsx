// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { formatSchoolHours } from "~/lib/school-hours-format";
import TutorDashboard from "./page";
import messages from "../../../../messages/en.json";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requestUser: vi.fn(),
  me: vi.fn(),
  total: vi.fn(),
  rooms: vi.fn(),
  features: vi.fn(),
  schedule: vi.fn(),
  tasks: vi.fn(),
  availability: vi.fn(),
  chairCount: vi.fn(),
}));
vi.mock("~/server/auth", () => ({ auth: mocks.auth }));
vi.mock("~/server/db", () => ({
  db: {
    user: { findUnique: mocks.requestUser },
    interviewAssignment: { count: mocks.chairCount },
  },
}));
vi.mock("~/server/program/features", () => ({ getFeatures: mocks.features }));
vi.mock("~/trpc/server", () => ({
  api: {
    tutor: {
      me: mocks.me,
      myMonthlyTotal: mocks.total,
      schedule: mocks.rooms,
    },
  },
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("next-intl/server", async () => {
  const { createTranslator } = await import("next-intl");
  const { default: catalog } = await import("../../../../messages/en.json");
  return {
    getTranslations: async () =>
      createTranslator({ locale: "en", messages: catalog }),
  };
});
vi.mock("~/app/_components/school-departure", () => ({
  DepartureBanner: () => null,
}));
vi.mock("~/app/_components/policy-consent", () => ({
  PolicyConsent: ({ slug }: { slug: string }) => (
    <div data-testid="policy-consent" data-slug={slug} />
  ),
}));
vi.mock("~/app/_components/session-view-state", () => ({
  SessionPagePosition: () => null,
}));
vi.mock("~/app/_components/ui/disclosure-section", () => ({
  DisclosureSection: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("~/app/(tutor)/_components/announcements-banner", () => ({
  AnnouncementsBanner: () => null,
}));
vi.mock("~/app/(tutor)/_components/time-availability", () => ({
  TimeAvailability: (props: unknown) => {
    mocks.availability(props);
    return null;
  },
}));
vi.mock("~/app/(tutor)/_components/tutor-pairings", () => ({
  TutorPairings: () => <p>Expanded pairings</p>,
}));
vi.mock("~/app/(tutor)/_components/my-interviews", () => ({
  MyInterviews: ({
    audience,
    showEmpty,
  }: {
    audience?: string;
    showEmpty?: boolean;
  }) => (
    <p>
      Interview workspace: {audience ?? "all"}
      {showEmpty ? " (empty-ready)" : ""}
    </p>
  ),
}));
vi.mock("~/app/(tutor)/_components/tutor-activation", () => ({
  TutorActivation: () => null,
}));
vi.mock("~/app/(tutor)/_components/tutor-discipline", () => ({
  TutorDiscipline: () => null,
}));
vi.mock("~/app/(tutor)/_components/qualification-requests", () => ({
  QualificationRequests: () => null,
}));
vi.mock("~/app/(tutor)/_components/subject-willingness", () => ({
  SubjectWillingness: () => null,
}));
vi.mock("~/app/(tutor)/_components/dashboard-tasks", () => ({
  DashboardTasks: (props: unknown) => {
    mocks.tasks(props);
    return <p>Task preview</p>;
  },
}));
vi.mock("~/app/(tutor)/_components/tutor-workspace", () => ({
  TutorWorkspace: ({
    header,
    notices,
    attention,
    schedule,
    chair,
    rooms,
    pairings,
    preferences,
    history,
  }: Record<string, ReactNode>) => (
    <>
      {header}
      {notices}
      {attention}
      <div data-testid="schedule-panel">{schedule}</div>
      {chair !== undefined && <div data-testid="chair-panel">{chair}</div>}
      {rooms !== undefined && <div data-testid="rooms-panel">{rooms}</div>}
      {pairings}
      {preferences}
      {history}
    </>
  ),
}));
vi.mock("~/app/(tutor)/_components/tutor-schedule", () => ({
  TutorSchedule: (props: unknown) => {
    mocks.schedule(props);
    return <p>Schedule content</p>;
  },
}));
vi.mock("~/app/history/personal-tutor-history", () => ({
  PersonalTutorHistory: () => <p>Personal tutor history</p>,
}));
vi.mock("~/app/(tutor)/_components/tutor-room-schedule", () => ({
  TutorRoomSchedule: () => <p>Read-only room grid</p>,
}));
vi.mock("~/app/_components/schedule-notices", () => ({
  ScheduleNotices: () => <p>Schedule notices</p>,
  UrgentScheduleNoticeStrip: () => null,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({
    user: { id: "tutor-login", name: "Synthetic Tutor" },
    tutorId: "tutor",
    role: "ADMIN",
  });
  mocks.requestUser.mockResolvedValue({
    id: "tutor-login",
    name: "Synthetic Tutor",
    role: "ADMIN",
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorId: "tutor",
    tutorAccessRevoked: false,
    tuteeMember: false,
    crewStatus: null,
    canTranslate: false,
    schoolDeparture: null,
    tutor: { id: "tutor", status: "ACTIVE" },
  });
  mocks.chairCount.mockResolvedValue(0);
  mocks.me.mockResolvedValue({ status: "ACTIVE" });
  mocks.total.mockResolvedValue({
    periodLabel: "Synthetic quarter",
    total: 0,
    earned: 0,
    extras: 0,
    punishments: 0,
  });
  mocks.features.mockResolvedValue({ INTERVIEWS: true, MEETINGS: true });
});
afterEach(cleanup);

it.each(["ACTIVE", "PENDING", "OPTED_OUT", "GRADUATED", "ARCHIVED"])(
  "composes the workspace with %s access and separates the chair tab from Schedule",
  async (status) => {
    // Management-linked ARCHIVED tutors are redirected to /admin; pure ARCHIVED tutors retain read-only history.
    if (status === "ARCHIVED") {
      mocks.requestUser.mockResolvedValueOnce({
        id: "tutor-login",
        name: "Synthetic Tutor",
        role: "TUTOR",
        emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
        mustChangePassword: false,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        tutorId: "tutor",
        tutorAccessRevoked: false,
        tuteeMember: false,
        crewStatus: null,
        canTranslate: false,
        schoolDeparture: null,
        tutor: { id: "tutor", status: "ARCHIVED" },
      });
    }
    mocks.me.mockResolvedValue({ status });
    render(await TutorDashboard());
    expect(mocks.schedule).toHaveBeenCalledWith(
      expect.objectContaining({
        active: status === "ACTIVE",
        interviewsEnabled: true,
        meetingsEnabled: true,
        compact: true,
        hasInterviewsTab: status === "ACTIVE",
      }),
    );
    expect(mocks.tasks).toHaveBeenCalledWith(
      expect.objectContaining({
        status,
        interviewsEnabled: true,
        meetingsEnabled: true,
        compact: true,
        hasInterviewsTab: status === "ACTIVE",
      }),
    );
    expect(mocks.availability).toHaveBeenCalledWith({
      active: status === "ACTIVE",
    });
    expect(
      screen.getByText("Expanded pairings").closest("#tutor-pairings"),
    ).toBeTruthy();
    expect(
      screen
        .getByText("Task preview")
        .compareDocumentPosition(screen.getByText("Schedule content")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      within(screen.getByTestId("schedule-panel")).queryByText(
        /Interview workspace:/,
      ),
    ).toBeNull();
    expect(!!screen.queryByTestId("chair-panel")).toBe(status === "ACTIVE");
    if (status === "ACTIVE") {
      expect(
        within(screen.getByTestId("chair-panel")).getByText(
          "Interview workspace: all (empty-ready)",
        ),
      ).toBeTruthy();
    }
    expect(screen.getByText("Personal tutor history")).toBeTruthy();
    expect(mocks.rooms).not.toHaveBeenCalled();
    expect(!!screen.queryByTestId("rooms-panel")).toBe(status === "ACTIVE");
    if (status === "ACTIVE") {
      expect(
        within(screen.getByTestId("rooms-panel")).getByText(
          "Read-only room grid",
        ),
      ).toBeTruthy();
    }
    expect(screen.getByText("Schedule notices")).toBeTruthy();
  },
);

it("omits the Interviews tab for ordinary tutors without interview assignments and shows it for assigned panelists", async () => {
  mocks.auth.mockResolvedValue({
    user: { id: "tutor-login", name: "Synthetic Tutor" },
    tutorId: "tutor",
    role: "TUTOR",
  });
  mocks.requestUser.mockResolvedValue({
    id: "tutor-login",
    name: "Synthetic Tutor",
    role: "TUTOR",
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorId: "tutor",
    tutorAccessRevoked: false,
    tuteeMember: false,
    crewStatus: null,
    canTranslate: false,
    schoolDeparture: null,
    tutor: { id: "tutor", status: "ACTIVE" },
  });
  mocks.chairCount.mockResolvedValueOnce(0);
  const first = render(await TutorDashboard());
  expect(mocks.chairCount).toHaveBeenLastCalledWith({
    where: { tutorId: "tutor" },
  });
  expect(screen.queryByTestId("chair-panel")).toBeNull();
  first.unmount();

  mocks.chairCount.mockResolvedValueOnce(1);
  const second = render(await TutorDashboard());
  expect(mocks.chairCount).toHaveBeenLastCalledWith({
    where: { tutorId: "tutor" },
  });
  expect(
    within(screen.getByTestId("chair-panel")).getByText(
      "Interview workspace: all (empty-ready)",
    ),
  ).toBeTruthy();
  second.unmount();

  // Inactive tutors and interview-disabled configurations still omit the Interviews tab.
  mocks.me.mockResolvedValueOnce({ status: "OPTED_OUT" });
  mocks.chairCount.mockResolvedValueOnce(1);
  const inactiveView = render(await TutorDashboard());
  expect(screen.queryByTestId("chair-panel")).toBeNull();
  inactiveView.unmount();

  mocks.features.mockResolvedValueOnce({
    INTERVIEWS: false,
    MEETINGS: true,
    DISCIPLINE: true,
    SERVICE_HOURS: true,
  });
  mocks.chairCount.mockResolvedValueOnce(1);
  render(await TutorDashboard());
  expect(screen.queryByTestId("chair-panel")).toBeNull();
});

it.each([
  [null, null, "/signin"],
  [
    { user: { id: "manager" }, role: "ADMIN" },
    {
      id: "manager",
      role: "ADMIN",
      emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
      mustChangePassword: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: null,
      tutorAccessRevoked: false,
      schoolDeparture: null,
      tutor: null,
    },
    "/admin",
  ],
  [
    { user: { id: "archived-admin-tutor" }, role: "ADMIN", tutorId: "tutor" },
    {
      id: "archived-admin-tutor",
      role: "ADMIN",
      emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
      mustChangePassword: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: "tutor",
      tutorAccessRevoked: false,
      schoolDeparture: null,
      tutor: { id: "tutor", status: "ARCHIVED" },
    },
    "/admin",
  ],
])(
  "guards the dashboard before participant reads for %j",
  async (session, actor, destination) => {
    mocks.auth.mockResolvedValue(session);
    mocks.requestUser.mockResolvedValue(actor);
    await expect(TutorDashboard()).rejects.toThrow(`redirect:${destination}`);
    expect(mocks.me).not.toHaveBeenCalled();
    expect(mocks.rooms).not.toHaveBeenCalled();
  },
);

it.each([
  { total: 0, earned: 0, extras: 0, punishments: 0 },
  { total: 0.25, earned: 0.25, extras: 0, punishments: 0 },
  { total: 2.25, earned: 1.75, extras: 0.75, punishments: 0.25 },
  { total: 13.8, earned: 11, extras: 2.8, punishments: 0 },
  { total: 10.3, earned: 11, extras: 2.8, punishments: 3.5 },
  { total: -1.5, earned: 0, extras: 0.5, punishments: 2 },
])(
  "shows the supplied service-hours total and separate breakdown for %j",
  async (hours) => {
    mocks.features.mockResolvedValue({ SERVICE_HOURS: true });
    mocks.total.mockResolvedValue({
      ...hours,
      periodLabel: "Synthetic quarter",
    });
    render(await TutorDashboard());

    const summary = within(
      screen.getByRole("region", { name: messages.dashboard.hours.title }),
    );
    expect(summary.getByText("Synthetic quarter")).toBeTruthy();
    const expectedTotal = `${formatSchoolHours(hours.total)} h`;
    expect(
      summary.getByText(
        (_, element) =>
          element?.textContent === expectedTotal &&
          ![...element.children].some(
            (child) => child.textContent === expectedTotal,
          ),
      ),
    ).toBeTruthy();
    const breakdown = within(summary.getByRole("list"));
    expect(
      breakdown.getByText(`${formatSchoolHours(hours.earned)} Earned`),
    ).toBeTruthy();
    expect(
      !!breakdown.queryByText(`+ ${formatSchoolHours(hours.extras)} Extras`),
    ).toBe(hours.extras > 0);
    expect(
      !!breakdown.queryByText(
        `− ${formatSchoolHours(hours.punishments)} Penalties`,
      ),
    ).toBe(hours.punishments > 0);
    expect(breakdown.getAllByRole("listitem")).toHaveLength(
      1 + Number(hours.extras > 0) + Number(hours.punishments > 0),
    );
  },
);

it("formats floating-point summation noise and repeating decimals cleanly on the service-hours card", async () => {
  mocks.features.mockResolvedValue({ SERVICE_HOURS: true });
  mocks.total.mockResolvedValue({
    periodLabel: "25-26 S2",
    total: 6.583333333333333,
    earned: 3.833333333333333,
    extras: 2.7500000000000004,
    punishments: 0,
  });
  render(await TutorDashboard());
  const summary = within(
    screen.getByRole("region", { name: messages.dashboard.hours.title }),
  );
  expect(
    summary.getByText((_, element) => element?.textContent === "6.5833 h"),
  ).toBeTruthy();
  const breakdown = within(summary.getByRole("list"));
  expect(breakdown.getByText("3.8333 Earned")).toBeTruthy();
  expect(breakdown.getByText("+ 2.75 Extras")).toBeTruthy();
  expect(summary.queryByText(/2\.7500000000000004|6\.583333333333333/)).toBeNull();
});

it("keeps zero hours visible without inventing a missing reporting period", async () => {
  mocks.features.mockResolvedValue({ SERVICE_HOURS: true });
  mocks.total.mockResolvedValue({
    periodLabel: null,
    total: 0,
    earned: 0,
    extras: 0,
    punishments: 0,
  });
  render(await TutorDashboard());
  const summary = screen.getByRole("region", {
    name: messages.dashboard.hours.title,
  });
  expect(within(summary).getByText("0 Earned")).toBeTruthy();
  expect(summary.textContent).not.toMatch(/Synthetic quarter|null|undefined|·/);
});

it.each([
  { service: false, crew: false },
  { service: true, crew: false },
  { service: false, crew: true },
  { service: true, crew: true },
])(
  "gates the tutoring service-hours card without rendering a crew hours card for %j",
  async ({ service, crew }) => {
    mocks.features.mockResolvedValue({ SERVICE_HOURS: service, CREW: crew });
    render(await TutorDashboard());
    expect(
      !!screen.queryByRole("region", { name: messages.dashboard.hours.title }),
    ).toBe(service);
    expect(screen.queryByText(messages.tutor.dashboard.crew.title)).toBeNull();
  },
);

it("surfaces a visible local Handbook link in the Tutor workspace masthead", async () => {
  mocks.features.mockResolvedValue({ SERVICE_HOURS: false });
  render(await TutorDashboard());
  const handbook = screen.getByRole("link", {
    name: messages.tutor.nav.handbook,
  });
  expect(handbook.getAttribute("href")).toBe("/handbook");
  expect(handbook.className).toContain("btn-secondary");
});

it("gives the main landmark tabIndex=-1 so skip links move programmatic focus (#1119)", async () => {
  render(await TutorDashboard());
  const main = screen.getByRole("main");
  expect(main.id).toBe("main-content");
  expect(main.tabIndex).toBe(-1);
});

it.each([
  { reason: "GRADUATED", expectedDeparted: true },
  { reason: null, expectedDeparted: false },
])(
  "passes departed=$expectedDeparted to TutorSchedule when schoolDeparture.reason is $reason",
  async ({ reason, expectedDeparted }) => {
    mocks.requestUser.mockResolvedValueOnce({
      id: "tutor-login",
      name: "Synthetic Tutor",
      role: "TUTOR",
      emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
      mustChangePassword: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: "tutor",
      tutorAccessRevoked: false,
      tuteeMember: false,
      crewStatus: null,
      canTranslate: false,
      schoolDeparture: { reason, observerRevoked: false, tutorDerived: false },
      tutor: { id: "tutor", status: reason ? "GRADUATED" : "ACTIVE" },
    });
    mocks.me.mockResolvedValueOnce({
      status: reason ? "GRADUATED" : "ACTIVE",
    });
    render(await TutorDashboard());
    expect(mocks.schedule).toHaveBeenLastCalledWith(
      expect.objectContaining({ departed: expectedDeparted }),
    );
    if (expectedDeparted) {
      expect(screen.queryByTestId("policy-consent")).toBeNull();
    } else {
      expect(screen.getByTestId("policy-consent")).toBeTruthy();
    }
  },
);

it.each(["GRADUATED", "OPTED_OUT", "ARCHIVED"] as const)(
  "omits PolicyConsent on /dashboard for read-only inactive tutor status %s",
  async (status) => {
    mocks.requestUser.mockResolvedValueOnce({
      id: "tutor-login",
      name: "Synthetic Tutor",
      role: "TUTOR",
      emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
      mustChangePassword: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: "tutor",
      tutorAccessRevoked: false,
      tuteeMember: false,
      crewStatus: null,
      canTranslate: false,
      schoolDeparture: null,
      tutor: { id: "tutor", status },
    });
    mocks.me.mockResolvedValueOnce({ status });
    render(await TutorDashboard());
    expect(screen.queryByTestId("policy-consent")).toBeNull();
  },
);

it("retains PolicyConsent on /dashboard for PENDING tutors completing activation", async () => {
  mocks.requestUser.mockResolvedValueOnce({
    id: "tutor-login",
    name: "Synthetic Tutor",
    role: "TUTOR",
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorId: "tutor",
    tutorAccessRevoked: false,
    tuteeMember: false,
    crewStatus: null,
    canTranslate: false,
    schoolDeparture: null,
    tutor: { id: "tutor", status: "PENDING" },
  });
  mocks.me.mockResolvedValueOnce({ status: "PENDING" });
  render(await TutorDashboard());
  expect(screen.getByTestId("policy-consent")).toBeTruthy();
});
