// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "~/test/query-client";
import en from "../../../messages/en.json";
import { ReadOnlyProvider } from "./read-only";
import { RequestAccountDialog } from "./request-account-dialog";

const mocks = vi.hoisted(() => ({
  queryResult: {
    data: undefined as Record<string, unknown> | undefined,
    isLoading: false,
    isFetching: false,
    error: null as { message: string; data?: { code?: string } } | null,
    refetch: vi.fn(),
  },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    admin: {
      requestAccountSummary: {
        useQuery: () => mocks.queryResult,
      },
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close() {
    this.removeAttribute("open");
  };
});

afterEach(cleanup);

describe("RequestAccountDialog", () => {
  it("shows registration date, returning status, attendance-based historical pairings, expandable details, and admin links", () => {
    mocks.queryResult = {
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(),
      data: {
        activeTermName: "26-27 Q1",
        account: {
          status: "registered",
          awaitingConfirmation: false,
          userId: "user-1",
          username: "awebb29",
          name: "Aaron Webb",
          email: "demo-aaron@example.test",
          registeredAt: new Date("2025-10-12T00:00:00Z"),
          emailVerifiedAt: new Date("2025-10-12T00:05:00Z"),
          suspendedAt: null,
          suspendedReason: null,
          role: "STUDENT",
          tuteeMember: true,
          isTutor: false,
          isCrew: false,
          academic: null,
        },
        standing: {
          isReturning: true,
          totalSessions: 4,
          presentCount: 3,
          excusedCount: 1,
          unexcusedCount: 0,
          priorTermCount: 1,
          enrollmentCount: 2,
          validYellowCards: 0,
          validRedCards: 0,
          sessionsTruncated: false,
        },
        currentPairings: [
          {
            id: "pair-curr",
            subject: "Algebra II",
            tutorName: "Alice Chen",
            tutorUsername: "achen30",
          },
        ],
        historicalPairings: [
          {
            pairingId: "pair-prev",
            subject: "Geometry",
            tutorName: "Ben Park",
            tutorUsername: "bpark28",
            termId: "term-prev",
            termName: "25-26 Q4",
            schoolYear: "25-26",
            quarter: "Q4",
            isCurrentTerm: false,
            totalSessions: 4,
            presentCount: 3,
            excusedCount: 1,
            unexcusedCount: 0,
            firstSessionDate: new Date("2026-04-02T00:00:00Z"),
            lastSessionDate: new Date("2026-04-23T00:00:00Z"),
            sessions: [
              {
                id: "sess-1",
                date: new Date("2026-04-23T00:00:00Z"),
                status: "PRESENT",
                absenceReason: null,
                tutorStatus: "PRESENT",
                startMin: 930,
                endMin: 990,
              },
              {
                id: "sess-2",
                date: new Date("2026-04-16T00:00:00Z"),
                status: "EXCUSED_ABSENT",
                absenceReason: "Sick note",
                tutorStatus: "PRESENT",
                startMin: 930,
                endMin: 990,
              },
            ],
          },
        ],
        enrollments: [
          {
            id: "tutee-1",
            name: "Aaron Webb",
            gradeLevel: "9",
            status: "ACTIVE",
            signupSource: "SELF_SERVICE",
            termName: "26-27 Q1",
            isCurrentTerm: true,
            submittedAt: new Date("2026-10-31T18:39:00Z"),
          },
          {
            id: "tutee-0",
            name: "Aaron Webb",
            gradeLevel: "8",
            status: "INACTIVE",
            signupSource: "SELF_SERVICE",
            termName: "25-26 Q4",
            isCurrentTerm: false,
            submittedAt: new Date("2026-03-15T10:00:00Z"),
          },
        ],
        disciplineCards: [],
        removals: [],
      },
    };

    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
          <ReadOnlyProvider value={false}>
            <RequestAccountDialog
              name="Aaron Webb"
              surveyId="survey-1"
              onClose={vi.fn()}
            />
          </ReadOnlyProvider>
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Aaron Webb · Account & History")).toBeTruthy();
    expect(screen.getByText("Returning student")).toBeTruthy();
    expect(screen.getByText("Account registered")).toBeTruthy();
    expect(screen.getByText("Registered")).toBeTruthy();
    expect(screen.getByText("@awebb29")).toBeTruthy();
    expect(screen.getByText(/Oct 12, 2025/)).toBeTruthy();
    expect(screen.getByText("Geometry")).toBeTruthy();
    expect(
      screen.getByText(/3 present · 1 excused · 0 unexcused/),
    ).toBeTruthy();

    // Expand historical pairing to see session log
    fireEvent.click(screen.getByText("Geometry"));
    expect(screen.getByText("Sick note")).toBeTruthy();

    // Quick links to management pages
    expect(
      screen.getByRole("link", { name: "Users & Roles" }).getAttribute("href"),
    ).toBe("/admin/users");
    expect(
      screen.getByRole("link", { name: "Tutee Roster" }).getAttribute("href"),
    ).toBe("/admin/tutees");
    expect(
      screen.getByRole("link", { name: "Pairings" }).getAttribute("href"),
    ).toBe("/admin/pairings");
    expect(
      screen
        .getByRole("link", { name: "Attendance Submissions" })
        .getAttribute("href"),
    ).toBe("/admin/attendance");
  });

  it("renders nothing for read-only observers", () => {
    const { container } = render(
      <QueryClientProvider client={createTestQueryClient()}>
        <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
          <ReadOnlyProvider value={true}>
            <RequestAccountDialog
              name="Aaron Webb"
              surveyId="survey-1"
              onClose={vi.fn()}
            />
          </ReadOnlyProvider>
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    expect(container.innerHTML).toBe("");
  });
});
