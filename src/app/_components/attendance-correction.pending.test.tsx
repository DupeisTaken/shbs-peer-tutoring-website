/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { AttendanceCorrection } from "./attendance-correction";
import { TableDetails } from "./ui/summary-table";
import { ProfileDialog } from "./profile-dialog";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";

const state = vi.hoisted(() => ({
  pending: false,
  error: null as null | {
    message: string;
    data?: { approvalId?: string; code?: string };
  },
  queryError: null as null | { message: string },
  version: new Date("2026-09-07"),
  comments: "Recorded comment",
  mutate: vi.fn(),
  reset: vi.fn(),
  invalidate: vi.fn(),
  refetch: vi.fn(),
  options: {} as { onSuccess: () => Promise<void>; onSettled: () => void },
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        sessions: { invalidate: state.invalidate },
        auditLog: { invalidate: state.invalidate },
        auditLogPage: { invalidate: state.invalidate },
      },
      corrections: { attendance: { invalidate: state.invalidate } },
    }),
    admin: {
      rooms: {
        useQuery: () => ({
          data: [{ id: "room", name: "Room A" }],
          isLoading: false,
        }),
      },
    },
    corrections: {
      attendance: {
        useQuery: () => ({
          data: state.queryError
            ? undefined
            : [
                {
                  id: "session",
                  mergeGroupId: null,
                  updatedAt: state.version,
                  date: new Date("2026-09-07"),
                  startMin: 930,
                  endMin: 990,
                  tutorStatus: "PRESENT",
                  tutorAbsentReason: null,
                  online: false,
                  actualRoomId: "room",
                  tutees: [
                    {
                      tuteeId: "student",
                      status: "PRESENT",
                      absenceReason: null,
                      tutee: { englishName: "Student Name" },
                    },
                  ],
                  comments: state.comments,
                  ratingPreparedness: 4,
                  ratingParticipation: 4,
                  ratingUnderstanding: 4,
                  ratingBehavior: 4,
                  ratingProgress: 4,
                },
              ],
          error: state.queryError,
          refetch: state.refetch,
        }),
      },
      correctAttendance: {
        useMutation: (options: typeof state.options) => {
          state.options = options;
          return {
            mutate: state.mutate,
            reset: state.reset,
            isPending: state.pending,
            error: state.error,
          };
        },
      },
    },
  },
}));
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  state.pending = false;
  state.error = null;
  state.queryError = null;
  state.version = new Date("2026-09-07");
  state.comments = "Recorded comment";
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const finishReviewDelay = () => {
  act(() => {
    vi.advanceTimersByTime(INTERVENTION_REVIEW_DELAY_MS);
  });
};

it("retains the actual inline attendance draft and version through a failed write", () => {
  const inline = () => (
    <NextIntlClientProvider locale="en" messages={en}>
      <AttendanceCorrection id="session" />
    </NextIntlClientProvider>
  );
  const view = render(inline());
  const reason = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: en.corrections.reason,
  });
  fireEvent.change(reason, { target: { value: "Inline attendance draft" } });
  const originalVersion = state.version;
  fireEvent.submit(reason.closest("form")!);
  expect(state.mutate).not.toHaveBeenCalled();
  finishReviewDelay();
  fireEvent.submit(reason.closest("form")!);
  state.pending = true;
  view.rerender(inline());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(reason.matches(":disabled")).toBe(true);
  expect(fireEvent.click(screen.getByText(en.corrections.editAttendance))).toBe(
    false,
  );
  state.pending = false;
  state.version = new Date("2026-09-08");
  state.error = { message: "Save failed" };
  state.options.onSettled();
  view.rerender(inline());
  expect(reason.value).toBe("Inline attendance draft");
  expect(screen.getByRole("alert").textContent).toBe("Save failed");
  fireEvent.submit(reason.closest("form")!);
  expect(state.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      reason: "Inline attendance draft",
      expectedUpdatedAt: originalVersion,
    }),
  );
});

function page(locale: "en" | "zh" = "en", ancestorPending?: boolean) {
  const correction = (
    <TableDetails title="Session details">
      <AttendanceCorrection id="session" />
    </TableDetails>
  );
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : zh}
      timeZone="Asia/Shanghai"
    >
      {ancestorPending === undefined ? (
        correction
      ) : (
        <ProfileDialog
          title="Parent"
          pending={ancestorPending}
          onClose={vi.fn()}
        >
          {correction}
        </ProfileDialog>
      )}
    </NextIntlClientProvider>
  );
}

it.each(["en", "zh"] as const)(
  "keeps the %s correction and version through a failed and queued write",
  (locale) => {
    const messages = locale === "en" ? en : zh;
    const view = render(page(locale));
    const opener = screen.getByRole("button", {
      name: `${messages.tablePatterns.details}: Session details`,
    });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog");
    const reason = within(dialog).getByRole<HTMLTextAreaElement>("textbox", {
      name: messages.corrections.reason,
    });
    const comments = within(dialog).getByRole<HTMLTextAreaElement>("textbox", {
      name: messages.corrections.comments,
    });
    fireEvent.change(reason, {
      target: { value: "Retain my correction reason" },
    });
    fireEvent.change(comments, { target: { value: "Edited comment" } });
    const form = reason.closest("form")!;
    finishReviewDelay();
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(state.mutate).toHaveBeenCalledTimes(1);
    const original = state.version;
    expect(state.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedUpdatedAt: original,
        reason: "Retain my correction reason",
        comments: "Edited comment",
        actualRoomId: "room",
        tutees: [
          { tuteeId: "student", status: "PRESENT", absenceReason: null },
        ],
      }),
    );
    state.pending = true;
    view.rerender(page(locale));
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    expect(reason.matches(":disabled")).toBe(true);
    expect(comments.matches(":disabled")).toBe(true);
    expect(
      fireEvent.click(
        within(dialog).getByText(messages.corrections.editAttendance),
      ),
    ).toBe(false);
    for (let i = 0; i < 3; i++) {
      expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
      fireEvent(dialog, new Event("cancel", { cancelable: true }));
    }
    fireEvent.submit(form);
    expect(state.mutate).toHaveBeenCalledTimes(1);
    state.pending = false;
    state.error = { message: "Correction failed" };
    state.version = new Date("2026-09-08");
    state.comments = "Background update";
    state.options.onSettled();
    view.rerender(page(locale));
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(reason.value).toBe("Retain my correction reason");
    expect(comments.value).toBe("Edited comment");
    expect(within(dialog).getByRole("alert").textContent).toBe(
      locale === "zh" ? zh.errorRecovery.generic : "Correction failed",
    );
    fireEvent.submit(form);
    expect(state.mutate).toHaveBeenCalledTimes(2);
    expect(state.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedUpdatedAt: original }),
    );
    state.error = {
      message: "Approval required",
      data: { approvalId: "approval" },
    };
    state.options.onSettled();
    view.rerender(page(locale));
    const queuedNotice = within(dialog).getByText(messages.approvals.queuedBody);
    expect(queuedNotice.getAttribute("role")).toBe("status");
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(reason.value).toBe("Retain my correction reason");
    expect(state.invalidate).not.toHaveBeenCalled();
    expect(dialog.getAttribute("aria-busy")).toBe("false");
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: messages.tablePatterns.close,
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  },
);

it("collapses only after an applied correction has synchronized and settled", async () => {
  const view = render(page());
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.tablePatterns.details}: Session details`,
    }),
  );
  const reason = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: en.corrections.reason,
  });
  fireEvent.change(reason, { target: { value: "Correction reason" } });
  finishReviewDelay();
  fireEvent.submit(reason.closest("form")!);
  state.pending = true;
  view.rerender(page());
  await act(() => state.options.onSuccess());
  expect(state.invalidate).toHaveBeenCalledTimes(4);
  expect(reason.closest("details")?.open).toBe(true);
  state.pending = false;
  state.options.onSettled();
  view.rerender(page());
  expect(reason.closest("details")?.open ?? false).toBe(false);
  expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("false");
});

it("blocks direct submission while an ancestor writes and releases without latching", () => {
  const view = render(page("en", false));
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.tablePatterns.details}: Session details`,
    }),
  );
  const reason = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: en.corrections.reason,
  });
  fireEvent.change(reason, { target: { value: "Draft" } });
  finishReviewDelay();
  view.rerender(page("en", true));
  fireEvent.submit(reason.closest("form")!);
  expect(state.mutate).not.toHaveBeenCalled();
  expect(reason.matches(":disabled")).toBe(true);
  view.rerender(page("en", false));
  expect(reason.matches(":disabled")).toBe(false);
  fireEvent.submit(reason.closest("form")!);
  expect(state.mutate).toHaveBeenCalledOnce();
});

it("replaces a conflicting draft only after explicit successful reload, even at the same version", async () => {
  const view = render(page());
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.tablePatterns.details}: Session details`,
    }),
  );
  const reason = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: en.corrections.reason,
  });
  const comments = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: en.corrections.comments,
  });
  fireEvent.change(reason, { target: { value: "Draft reason" } });
  fireEvent.change(comments, { target: { value: "Draft comment" } });
  state.error = { message: "Conflict", data: { code: "CONFLICT" } };
  view.rerender(page());
  state.refetch.mockResolvedValue({ isSuccess: false, data: undefined });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  });
  expect(reason.value).toBe("Draft reason");
  expect(comments.value).toBe("Draft comment");
  expect(state.reset).not.toHaveBeenCalled();
  state.refetch.mockResolvedValue({
    isSuccess: true,
    data: [
      {
        id: "session",
        mergeGroupId: null,
        updatedAt: state.version,
        date: new Date("2026-09-07"),
        startMin: 930,
        endMin: 990,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        online: false,
        actualRoomId: "room",
        tutees: [],
        comments: "Reloaded comment",
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
      },
    ],
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  });
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.corrections.reason,
    }).value,
  ).toBe("");
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.corrections.comments,
    }).value,
  ).toBe("Reloaded comment");
  expect(state.reset).toHaveBeenCalledOnce();
});

it("blocks direct save during an explicit reload without treating the read as a write", async () => {
  state.error = { message: "Conflict", data: { code: "CONFLICT" } };
  let release!: (result: { isSuccess: boolean }) => void;
  state.refetch.mockReturnValue(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  render(page());
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.tablePatterns.details}: Session details`,
    }),
  );
  const dialog = screen.getByRole("dialog");
  const reason = within(dialog).getByRole<HTMLTextAreaElement>("textbox", {
    name: en.corrections.reason,
  });
  fireEvent.change(reason, { target: { value: "Retained" } });
  finishReviewDelay();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.academics.reload }),
  );
  expect(reason.matches(":disabled")).toBe(true);
  fireEvent.submit(reason.closest("form")!);
  expect(state.mutate).not.toHaveBeenCalled();
  expect(dialog.getAttribute("aria-busy")).toBe("false");
  expect(
    within(dialog)
      .getByRole<HTMLButtonElement>("button", { name: en.tablePatterns.close })
      .matches(":disabled"),
  ).toBe(false);
  await act(async () => {
    release({ isSuccess: false });
  });
  expect(reason.matches(":disabled")).toBe(false);
  expect(reason.value).toBe("Retained");
  fireEvent.submit(reason.closest("form")!);
  expect(state.mutate).toHaveBeenCalledOnce();
});

it("localizes inline saveError and query error alerts in non-English locales (#1365)", () => {
  state.error = {
    message: "Attendance changed. Reload before correcting it.",
    data: { code: "CONFLICT" },
  };
  const view = render(
    <NextIntlClientProvider locale="zh" messages={zh} timeZone="Asia/Shanghai">
      <AttendanceCorrection id="session" />
    </NextIntlClientProvider>,
  );

  const conflictAlert = screen.getByRole("alert");
  expect(conflictAlert.textContent).toBe("考勤记录已变更，请重新加载后再更正。");
  expect(conflictAlert.textContent).not.toContain("Attendance changed");
  expect(
    screen.getByRole("button", { name: zh.academics.reload }),
  ).toBeTruthy();

  state.error = {
    message: "Include each recorded tutee exactly once.",
    data: { code: "BAD_REQUEST" },
  };
  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh} timeZone="Asia/Shanghai">
      <AttendanceCorrection id="session" />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toBe(
    "每位已记录的学习伙伴只能且必须包含一次。",
  );

  // Also verify load/query error alert is localized in non-English locales.
  state.error = null;
  state.queryError = { message: "Administrator access required." };
  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh} timeZone="Asia/Shanghai">
      <AttendanceCorrection id="session" />
    </NextIntlClientProvider>,
  );
  const queryAlert = screen.getByRole("alert");
  expect(queryAlert.textContent).toBe("需要管理员权限。");
  expect(queryAlert.className).toContain("text-red-600");
});

it("resets save error and hides the stale CONFLICT Reload button when collapsing and reopening details (#1377)", async () => {
  const inline = () => (
    <NextIntlClientProvider locale="en" messages={en}>
      <AttendanceCorrection id="session" />
    </NextIntlClientProvider>
  );
  state.reset.mockImplementation(() => {
    state.error = null;
  });
  const view = render(inline());
  state.error = { message: "Session changed", data: { code: "CONFLICT" } };
  view.rerender(inline());

  expect(screen.getByRole("alert").textContent).toBe("Session changed");
  expect(
    screen.getByRole("button", { name: en.academics.reload }),
  ).toBeTruthy();

  // While busy/pending, collapsing is blocked and save.reset() must not fire.
  state.pending = true;
  view.rerender(inline());
  const details = view.container.querySelector("details")!;
  details.open = false;
  fireEvent(details, new Event("toggle"));
  expect(details.open).toBe(true);
  expect(state.reset).not.toHaveBeenCalled();

  // Once settled/idle, collapsing resets the stale error and clears the snapshot.
  state.pending = false;
  state.version = new Date("2026-09-09");
  state.comments = "Fresh comment after reopen";
  view.rerender(inline());
  details.open = false;
  fireEvent(details, new Event("toggle"));
  expect(state.reset).toHaveBeenCalledTimes(1);

  // Reopening mounts a clean form with fresh data and no stale error or Reload button.
  view.rerender(inline());
  details.open = true;
  fireEvent(details, new Event("toggle"));
  view.rerender(inline());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: en.academics.reload })).toBeNull();
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.corrections.comments,
    }).value,
  ).toBe("Fresh comment after reopen");
  expect(state.reset).toHaveBeenCalledTimes(1);
});

it("ignores a late-resolving reload if details was collapsed while refetch was in flight (#1377)", async () => {
  const inline = () => (
    <NextIntlClientProvider locale="en" messages={en}>
      <AttendanceCorrection id="session" />
    </NextIntlClientProvider>
  );
  state.error = { message: "Conflict", data: { code: "CONFLICT" } };
  let release!: (result: {
    isSuccess: boolean;
    data?: unknown[];
  }) => void;
  state.refetch.mockReturnValue(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const view = render(inline());
  fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));

  // Collapse while reload refetch is still in flight.
  const details = view.container.querySelector("details")!;
  details.open = false;
  fireEvent(details, new Event("toggle"));
  expect(state.reset).toHaveBeenCalledTimes(1);

  // Resolving the stale reload must not repopulate snapshot or call reset again.
  await act(async () => {
    release({
      isSuccess: true,
      data: [
        {
          id: "session",
          mergeGroupId: null,
          updatedAt: new Date("2026-09-07"),
          date: new Date("2026-09-07"),
          startMin: 930,
          endMin: 990,
          tutorStatus: "PRESENT",
          tutorAbsentReason: null,
          online: false,
          actualRoomId: "room",
          tutees: [],
          comments: "Stale in-flight reload",
          ratingPreparedness: 4,
          ratingParticipation: 4,
          ratingUnderstanding: 4,
          ratingBehavior: 4,
          ratingProgress: 4,
        },
      ],
    });
  });
  expect(state.reset).toHaveBeenCalledTimes(1);

  state.comments = "Latest record on reopen";
  view.rerender(inline());
  details.open = true;
  fireEvent(details, new Event("toggle"));
  view.rerender(inline());
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.corrections.comments,
    }).value,
  ).toBe("Latest record on reopen");
});
