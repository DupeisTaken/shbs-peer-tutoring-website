// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as programTime from "~/lib/program-time";

const state = vi.hoisted(() => ({
  status: "ACCEPTED",
  type: "INITIAL",
  isHead: false,
  canChair: true,
  invalid: false,
  schedule: vi.fn(),
  vote: vi.fn(),
  decide: vi.fn(),
  scheduleOnSuccess: null as null | ((updated?: unknown, vars?: unknown) => void),
  decideOnSuccess: null as null | (() => Promise<void>),
  invMyInterviews: vi.fn(),
  invPersonalInterviews: vi.fn(),
  invNotifList: vi.fn(),
  invNotifUnread: vi.fn(),
  invTutorApps: vi.fn(),
  invNavCounts: vi.fn(),
  invActivity: vi.fn(),
  invOptions: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useTimeZone: () => "Asia/Shanghai",
  useFormatter: () => ({
    dateTime: (date: Date, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat("en", {
        timeZone: "Asia/Shanghai",
        ...options,
      }).format(date),
  }),
  useTranslations: () => (key: string) => key,
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      tutor: { myInterviews: { invalidate: state.invMyInterviews } },
      personalSchedule: {
        interviews: { invalidate: state.invPersonalInterviews },
      },
      notification: {
        list: { invalidate: state.invNotifList },
        unreadCount: { invalidate: state.invNotifUnread },
      },
      admin: {
        tutorApplications: { invalidate: state.invTutorApps },
        navQueueCounts: { invalidate: state.invNavCounts },
        activitySummary: { invalidate: state.invActivity },
      },
      interviewManagement: {
        options: { invalidate: state.invOptions },
      },
    }),
    tutor: {
      setInterviewTime: {
        useMutation: (opts?: { onSuccess?: typeof state.scheduleOnSuccess }) => {
          state.scheduleOnSuccess = opts?.onSuccess ?? null;
          return { mutate: state.schedule, reset: vi.fn(), isPending: false };
        },
      },
      decideInterview: {
        useMutation: (opts?: { onSuccess?: typeof state.decideOnSuccess }) => {
          state.decideOnSuccess = opts?.onSuccess ?? null;
          return {
            mutate: state.decide,
            reset: vi.fn(),
            isPending: false,
            isSuccess: false,
            error: null,
          };
        },
      },
      castInterviewVote: {
        useMutation: () => ({
          mutate: state.vote,
          reset: vi.fn(),
          isPending: false,
        }),
      },
      myInterviews: {
        useQuery: () => ({
          data: [
            {
              id: "application-1",
              name: "Closed Applicant",
              email: "closed@example.test",
              isHead: state.isHead,
              canChair: state.isHead && state.canChair,
              isInvalid: state.invalid,
              type: state.type,
              qualificationReason:
                "Completed advanced coursework with teaching evidence.",
              subjectIntents: [
                { subject: { name: "Mathematics" }, taken: true, grade: "A" },
              ],
              interviewers: [
                { tutor: { englishName: "Panel Chair" }, isHead: true },
              ],
              interviewAt: null,
              votes: [
                {
                  tutorId: "panel-chair",
                  accept: true,
                  comment: "Strong demo",
                  tutor: { englishName: "Panel Chair" },
                },
              ],
              myVote: { accept: true, comment: "Strong demo" },
              status: state.status,
              tally: { accepts: 1, rejects: 0 },
              decisionComment: "Accepted after panel review",
              decidedByTutor: { englishName: "Panel Chair" },
              updatedAt: new Date("2026-09-10T00:00:00Z"),
            },
          ],
        }),
      },
    },
  },
}));

import { MyInterviews } from "./my-interviews";

function show() {
  const view = render(<MyInterviews />);
  // Inspect completed evidence by deliberately expanding its retained disclosure.
  const menu = screen.queryByRole("button", {
    name: "interviewReview.completed",
  });
  if (menu) fireEvent.click(menu);
  return view;
}

afterEach(() => {
  cleanup();
  state.status = "ACCEPTED";
  state.isHead = false;
  state.canChair = true;
  state.type = "INITIAL";
  state.invalid = false;
  state.schedule.mockClear();
  state.vote.mockClear();
});

it.each(["ACCEPTED", "REJECTED"] as const)(
  "renders completed %s panel voting as read-only while retaining votes and outcome",
  (status) => {
    state.status = status;
    show();

    const acceptButton = screen.getByRole("button", {
      name: /tutor\.interviews\.accept/,
    });
    const rejectButton = screen.getByRole("button", {
      name: /tutor\.interviews\.reject/,
    });
    const comment = screen.getByPlaceholderText(
      "tutor.interviews.voteCommentPlaceholder",
    );

    expect((acceptButton as HTMLButtonElement).disabled).toBe(true);
    expect((rejectButton as HTMLButtonElement).disabled).toBe(true);
    expect((comment as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toContain(
      "tutor.interviews.votingClosed",
    );
    expect(screen.getByText(/Strong demo/)).toBeTruthy();
    expect(screen.getByText("Mathematics · A", { exact: true })).toBeTruthy();
    expect(screen.queryByText(/Completed advanced coursework/)).toBeNull();
    expect(
      screen.getByText(
        `tutor.interviews.status${status === "ACCEPTED" ? "Accepted" : "Rejected"}`,
      ),
    ).toBeTruthy();
  },
);

it("gives an additional-request chair labelled scheduling controls and routes decisions to management", () => {
  state.status = "INTERVIEW";
  state.type = "HIGHER_LEVEL";
  state.isHead = true;
  show();
  expect(screen.getByText("Mathematics", { exact: true })).toBeTruthy();
  expect(screen.queryByText(/Mathematics ·/)).toBeNull();
  expect(screen.getByText(/Completed advanced coursework/)).toBeTruthy();
  const when = screen.getByLabelText("tutor.interviews.setTime");
  fireEvent.change(when, { target: { value: "2026-09-22T15:30" } });
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.interviews.setTime" }),
  );
  expect(state.schedule).toHaveBeenCalledWith({
    applicationId: "application-1",
    interviewAt: new Date("2026-09-22T07:30:00Z"),
    expectedUpdatedAt: new Date("2026-09-10T00:00:00Z"),
  });
  expect(
    screen.getByLabelText("tutor.interviews.voteCommentPlaceholder"),
  ).toBeTruthy();
  expect(
    screen
      .getByRole("link", { name: "qualificationRequests.reviewLink" })
      .getAttribute("href"),
  ).toBe("/admin/applications#application-application-1");
  expect(
    screen.queryByPlaceholderText(
      "tutor.interviews.decisionCommentPlaceholder",
    ),
  ).toBeNull();
});

it("retains recalled interview evidence with voting and scheduling closed", () => {
  state.status = "RECALLED";
  state.type = "HIGHER_LEVEL";
  state.isHead = true;
  show();
  expect(screen.getByText("qualificationRequests.RECALLED")).toBeTruthy();
  expect(screen.getByText(/Strong demo/)).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: /tutor\.interviews\.accept/,
    }).disabled,
  ).toBe(true);
  expect(
    screen.queryByRole("button", { name: "tutor.interviews.setTime" }),
  ).toBeNull();
  expect(
    screen.queryByRole("link", { name: "qualificationRequests.reviewLink" }),
  ).toBeNull();
});

it("pauses a flagged initial interview without exposing staff reason or dropping prior votes", () => {
  state.status = "INTERVIEW";
  state.isHead = true;
  state.invalid = true;
  show();
  expect(screen.getByText("badge")).toBeTruthy();
  expect(screen.getByText("processingPaused")).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: /tutor\.interviews\.accept/,
    }).disabled,
  ).toBe(true);
  expect(
    screen.queryByRole("button", { name: "tutor.interviews.setTime" }),
  ).toBeNull();
  expect(
    screen.queryByPlaceholderText(
      "tutor.interviews.decisionCommentPlaceholder",
    ),
  ).toBeNull();
  expect(screen.getByText(/Strong demo/)).toBeTruthy();
});

it.each(["INITIAL", "ADDITIONAL_SUBJECT", "HIGHER_LEVEL"])(
  "retains a legacy %s chair's panel and vote while hiding ineligible chair actions",
  (type) => {
    state.status = "INTERVIEW";
    state.type = type;
    state.isHead = true;
    state.canChair = false;
    show();

    expect(screen.getByText("interviewReview.chairNeedsUpdate")).toBeTruthy();
    expect(screen.queryByLabelText("tutor.interviews.setTime")).toBeNull();
    expect(
      screen.queryByLabelText("tutor.interviews.decisionCommentPlaceholder"),
    ).toBeNull();
    expect(
      screen.queryByRole("link", { name: "qualificationRequests.reviewLink" }),
    ).toBeNull();
    const vote = screen.getByRole<HTMLButtonElement>("button", {
      name: /tutor\.interviews\.accept/,
    });
    expect(vote.disabled).toBe(false);
    fireEvent.click(vote);
    expect(state.vote).toHaveBeenCalledWith({
      applicationId: "application-1",
      accept: true,
      comment: "Strong demo",
    });
    expect(state.schedule).not.toHaveBeenCalled();
  },
);

it("retains a final decision when its recorded chair no longer has chair authority", () => {
  state.isHead = true;
  state.canChair = false;
  show();
  expect(screen.getByText("tutor.interviews.statusAccepted")).toBeTruthy();
  expect(screen.getByText(/Accepted after panel review/)).toBeTruthy();
  expect(screen.queryByText("interviewReview.chairNeedsUpdate")).toBeNull();
});

it("labels panel vote emojis for assistive technology, localizes invalid-date errors, and invalidates cross-view caches (#1123)", async () => {
  state.status = "INTERVIEW";
  state.type = "INITIAL";
  state.isHead = true;
  state.canChair = true;
  state.invMyInterviews.mockResolvedValue(undefined);
  state.invPersonalInterviews.mockResolvedValue(undefined);
  state.invNotifList.mockResolvedValue(undefined);
  state.invNotifUnread.mockResolvedValue(undefined);
  state.invTutorApps.mockResolvedValue(undefined);
  state.invNavCounts.mockResolvedValue(undefined);
  state.invActivity.mockResolvedValue(undefined);
  state.invOptions.mockResolvedValue(undefined);

  show();

  // Panel vote emoji is aria-hidden and paired with localized sr-only text.
  const voteItem = screen.getByText(/Panel Chair — Strong demo/).closest("li")!;
  expect(
    voteItem.querySelector('[aria-hidden="true"]')?.textContent,
  ).toBe("👍");
  expect(voteItem.querySelector(".sr-only")?.textContent).toContain(
    "tutor.interviews.accept",
  );

  // Non-Error date parse throw falls back to localized workflows.invalidDate (never hardcoded "Invalid date").
  const parseSpy = vi
    .spyOn(programTime, "parseProgramDateTime")
    .mockImplementationOnce(() => {
      throw Object.create(null) as Error;
    });
  try {
    const timeInput = screen.getByLabelText("tutor.interviews.setTime");
    fireEvent.change(timeInput, { target: { value: "2026-10-01T12:00" } });
    fireEvent.click(
      screen.getByRole("button", { name: "tutor.interviews.setTime" }),
    );
    expect(screen.getByRole("alert").textContent).toBe("workflows.invalidDate");
  } finally {
    parseSpy.mockRestore();
  }

  // HeadScheduler onSuccess invalidates myInterviews, personalSchedule, tutorApplications, options.
  state.scheduleOnSuccess?.(undefined, undefined);
  await Promise.resolve();
  expect(state.invMyInterviews).toHaveBeenCalled();
  expect(state.invPersonalInterviews).toHaveBeenCalled();
  expect(state.invTutorApps).toHaveBeenCalled();
  expect(state.invOptions).toHaveBeenCalled();

  // HeadDecision onSuccess invalidates notifications, admin queues, activity, applications, options.
  await state.decideOnSuccess?.();
  expect(state.invNotifList).toHaveBeenCalledTimes(1);
  expect(state.invNotifUnread).toHaveBeenCalledTimes(1);
  expect(state.invNavCounts).toHaveBeenCalledTimes(1);
  expect(state.invActivity).toHaveBeenCalledTimes(1);
});

it("keeps chair Approve/Reject enabled with empty comment, validates via FieldError, uses visible label, and styles Reject as btn-danger (#1044, #1055, #1056)", () => {
  state.status = "INTERVIEW";
  state.type = "INITIAL";
  state.isHead = true;
  state.canChair = true;
  show();

  const commentInput = screen.getByLabelText<HTMLInputElement>(
    /tutor\.interviews\.decisionCommentLabel/,
  );
  expect(commentInput.id).toBeTruthy();
  const label = document.querySelector(`label[for="${commentInput.id}"]`);
  expect(label).toBeTruthy();
  expect(label?.className).toContain("label");
  expect(label?.textContent).toContain("required");

  const approveBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: "tutor.interviews.approve",
  });
  const rejectBtn = within(approveBtn.parentElement!).getByRole<HTMLButtonElement>(
    "button",
    {
      name: "tutor.interviews.reject",
    },
  );
  expect(rejectBtn.className).toContain("btn-danger");
  // Tally is 1 accept vs 0 reject with panelSize 1 -> Approve is eligible and enabled even when comment is empty
  expect(approveBtn.disabled).toBe(false);
  expect(rejectBtn.disabled).toBe(true);

  fireEvent.click(approveBtn);
  expect(state.decide).not.toHaveBeenCalled();
  expect(commentInput.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(commentInput);
  expect(screen.getByRole("alert").textContent).toContain(
    "formValidation.enterComment",
  );
});
