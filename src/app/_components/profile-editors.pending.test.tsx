/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ComponentProps } from "react";
import en from "../../../messages/en.json";
import { AccountProfileEditor } from "./account-profile-editor";
import { TutorProfileEditor } from "./tutor-profile-editor";
import { TuteeEditor } from "./tutee-editor";
import { useDialogPending } from "./ui/modal";
import { createTestQueryClient } from "~/test/query-client";

const state = vi.hoisted(() => ({
  pending: false,
  childPending: false,
  error: null as { message: string; data?: { code: string } } | null,
  subjects: [] as unknown[] | undefined,
  slots: [] as unknown[] | undefined,
  subjectError: null as { message: string } | null,
  slotError: null as { message: string } | null,
  mutate: vi.fn(),
  fetchAccounts: vi.fn(),
  fetchRoster: vi.fn(),
  reset: vi.fn(),
  retrySubjects: vi.fn(),
  retrySlots: vi.fn(),
  success: () => Promise.resolve(),
  settled: (): void => undefined,
}));

vi.mock("~/trpc/react", async () => {
  const useMutation = (options: {
    onSuccess: () => Promise<void>;
    onSettled: () => void;
  }) => {
    state.success = options.onSuccess;
    state.settled = options.onSettled;
    return {
      mutate: state.mutate,
      isPending: state.pending,
      error: state.error,
      reset: state.reset,
    };
  };
  const invalidation = { invalidate: () => Promise.resolve() };
  return {
    api: {
      // Keep the real historical section mounted with its permission dependency;
      // this suite exercises contact drafts, not the independently tested link form.
      tutorHistory: {
        permissions: {
          useQuery: () => ({ data: { canLink: false, canCorrectOwnership: false } }),
        },
      },
      useUtils: () => ({
        admin: {
          accounts: { ...invalidation, fetch: state.fetchAccounts },
          tutors: { ...invalidation, fetch: state.fetchRoster },
          tutees: { ...invalidation, fetch: state.fetchRoster },
          pairings: invalidation,
          tuteeStats: invalidation,
        },
        account: { me: invalidation },
        tuteeHistory: invalidation,
        student: invalidation,
      }),
      program: {
        ...(
          await import("~/test/name-field-policy-fixtures")
        ).nameFieldPolicyQueries(),
        profilePolicy: {
          useQuery: () => ({
            data: { offeredGrades: [10], currentSchoolYear: "26-27" },
          }),
        },
      },
      admin: {
        updateAccountProfile: { useMutation },
        updateTutor: { useMutation },
        updateTutee: { useMutation },
        subjects: {
          useQuery: () => ({
            data: state.subjects,
            error: state.subjectError,
            refetch: state.retrySubjects,
          }),
        },
        timeSlots: {
          useQuery: () => ({
            data: state.slots,
            error: state.slotError,
            refetch: state.retrySlots,
          }),
        },
      },
    },
  };
});
vi.mock("./academic-profile", () => ({
  AcademicPanel: () => {
    const busy = useDialogPending(state.childPending);
    return <input aria-label="Independent academic draft" disabled={busy} />;
  },
}));
vi.mock("./school-departure", () => ({ SchoolDeparturePanel: () => null }));

beforeEach(() => {
  state.pending = false;
  state.childPending = false;
  state.error = null;
  state.subjects = [];
  state.slots = [];
  state.subjectError = null;
  state.slotError = null;
  vi.clearAllMocks();
  // Model the committed row returned by the authorized forced read.
  const fresh = () => ({
    ...row,
    ...(state.mutate.mock.calls.at(-1)?.[0] as Record<string, unknown>),
    userId: "account",
    profileVersion: 8,
    updatedAt: new Date("2026-09-02"),
  });
  state.fetchAccounts.mockImplementation(async () => ({ rows: [fresh()] }));
  state.fetchRoster.mockImplementation(async () => [fresh()]);
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
});
afterEach(cleanup);

const row = {
  id: "person",
  firstName: "Original",
  lastName: "Person",
  englishName: "Original Person",
  preferredName: null,
  alternativeNames: null,
  gradeLevel: null,
  status: "ACTIVE",
  historical: false,
  updatedAt: new Date("2026-09-01"),
  user: { id: "account", email: "person@example.test" },
  availabilities: [],
};
type Kind = "account" | "tutor" | "tutee";
function editor(kind: Kind, close: () => void) {
  return (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      {kind === "account" ? (
        <AccountProfileEditor
          onClose={close}
          profile={{
            ...row,
            name: row.englishName,
            userId: "account",
            profileVersion: 7,
          }}
        />
      ) : kind === "tutor" ? (
        <TutorProfileEditor
          onClose={close}
          row={
            row as unknown as ComponentProps<typeof TutorProfileEditor>["row"]
          }
        />
      ) : (
        <TuteeEditor
          onClose={close}
          row={row as unknown as ComponentProps<typeof TuteeEditor>["row"]}
        />
      )}
    </NextIntlClientProvider>
  );
}

it.each<Kind>(["account", "tutor", "tutee"])(
  "freezes the %s submitted draft and dismissal, then restores the failed draft",
  (kind) => {
    const close = vi.fn();
    const view = render(editor(kind, close));
    const name = screen.getByLabelText<HTMLInputElement>("First Name Required");
    fireEvent.change(name, { target: { value: "Corrected" } });
    const submit = screen.getByRole("button", {
      name: kind === "tutee" ? "Save Details" : "Save profile",
    });
    fireEvent.click(submit);
    // A second event can arrive before React renders mutation.isPending.
    fireEvent.click(submit);
    expect(state.mutate).toHaveBeenCalledTimes(1);
    expect(state.mutate.mock.calls[0]?.[0]).toMatchObject({
      firstName: "Corrected",
    });
    if (kind === "account")
      expect(state.mutate.mock.calls[0]?.[0]).toMatchObject({
        expectedProfileVersion: 7,
      });
    else
      expect(state.mutate.mock.calls[0]?.[0]).toMatchObject({
        expectedUpdatedAt: row.updatedAt,
        email: "person@example.test",
      });
    state.pending = true;
    view.rerender(editor(kind, close));
    expect(name.matches(":disabled")).toBe(true);
    expect(
      screen.getByLabelText<HTMLInputElement>("Independent academic draft")
        .disabled,
    ).toBe(true);
    const closeButton = screen.getByRole<HTMLButtonElement>("button", {
      name: "Close",
    });
    expect(closeButton.disabled).toBe(true);
    fireEvent.click(closeButton);
    fireEvent(
      screen.getByRole("dialog"),
      new Event("cancel", { cancelable: true }),
    );
    expect(close).not.toHaveBeenCalled();
    state.pending = false;
    state.error = { message: "Save failed" };
    state.settled();
    view.rerender(editor(kind, close));
    expect(name.matches(":disabled")).toBe(false);
    expect(name.value).toBe("Corrected");
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(submit);
    expect(state.mutate).toHaveBeenCalledTimes(2);
  },
);

it.each<Kind>(["account", "tutor", "tutee"])(
  "protects the %s parent while an independent section saves",
  (kind) => {
    const close = vi.fn();
    const view = render(editor(kind, close));
    state.childPending = true;
    view.rerender(editor(kind, close));
    expect(
      screen.getByLabelText("First Name Required").matches(":disabled"),
    ).toBe(true);
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Close" }).disabled,
    ).toBe(true);
    // Disabled fieldsets do not guard a dispatched/programmatic form submission.
    const form = screen.getByLabelText("First Name Required").closest("form")!;
    fireEvent.submit(form);
    expect(state.mutate).not.toHaveBeenCalled();
    state.childPending = false;
    view.rerender(editor(kind, close));
    expect(
      screen.getByLabelText("First Name Required").matches(":disabled"),
    ).toBe(false);
    fireEvent.submit(form);
    expect(state.mutate).toHaveBeenCalledOnce();
  },
);

it.each<Kind>(["account", "tutor", "tutee"])(
  "keeps the %s editor mounted when its save completes before another section",
  async (kind) => {
    const close = vi.fn();
    const view = render(editor(kind, close));
    const name = screen.getByLabelText<HTMLInputElement>("First Name Required");
    fireEvent.change(name, { target: { value: "Saved parent draft" } });
    fireEvent.submit(name.closest("form")!);
    // Exercise an already admitted overlap, including independent completion order.
    state.pending = true;
    state.childPending = true;
    view.rerender(editor(kind, close));
    await act(() => state.success());
    expect(close).not.toHaveBeenCalled();
    state.pending = false;
    state.settled();
    view.rerender(editor(kind, close));
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("true");
    expect(name.value).toBe("Saved parent draft");
    fireEvent.submit(name.closest("form")!);
    expect(state.mutate).toHaveBeenCalledOnce();
    state.childPending = false;
    view.rerender(editor(kind, close));
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("false");
    const freshName = screen.getByLabelText<HTMLInputElement>(
      "First Name Required",
    );
    expect(freshName.matches(":disabled")).toBe(false);
    expect(freshName.value).toBe("Saved parent draft");
    expect(screen.getByText(en.accountProfile.sectionSaved)).toBeTruthy();
    expect(state.mutate).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(close).toHaveBeenCalledOnce();
  },
);

it("keeps a successfully synchronized account section editable until deliberate Close", async () => {
  const close = vi.fn();
  render(editor("account", close));
  await act(() => state.success());
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByText(en.accountProfile.sectionSaved)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(close).toHaveBeenCalledOnce();
});

it("requires a successful fresh server read before replacing the account name and version", async () => {
  const client = createTestQueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false } },
  });
  const queryKey = ["accounts"];
  client.setQueryData(queryKey, {
    rows: [
      {
        ...row,
        userId: "account",
        name: "Cached Person",
        firstName: "Cached",
        profileVersion: 7,
      },
    ],
  });
  const queryFn = vi.fn(async () => ({
    rows: [
      {
        ...row,
        userId: "someone-else",
        name: "Wrong Person",
        firstName: "Wrong",
        profileVersion: 90,
      },
      {
        ...row,
        userId: "account",
        name: "Server Person",
        firstName: "Server",
        profileVersion: 8,
      },
    ],
  }));
  queryFn.mockRejectedValueOnce(new Error("Fresh identity read failed"));
  state.fetchAccounts.mockImplementation(
    (_input, options: { staleTime?: number }) =>
      client.fetchQuery({ queryKey, queryFn, ...options }),
  );
  state.error = { message: "Conflict", data: { code: "CONFLICT" } };
  try {
    render(editor("account", vi.fn()));
    const name = screen.getByLabelText<HTMLInputElement>("First Name Required");
    fireEvent.change(name, { target: { value: "Retained" } });
    const reload = screen.getByRole("button", {
      name: en.accountProfile.reloadIdentity,
    });
    await act(async () => {
      fireEvent.click(reload);
    });
    expect(queryFn).toHaveBeenCalledOnce();
    expect(screen.getByText("Fresh identity read failed")).toBeTruthy();
    expect(name.value).toBe("Retained");
    expect(state.reset).not.toHaveBeenCalled();
    fireEvent.submit(name.closest("form")!);
    expect(state.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        firstName: "Retained",
        expectedProfileVersion: 7,
      }),
    );
    state.settled();
    await act(async () => {
      fireEvent.click(reload);
    });
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(name.value).toBe("Server");
    fireEvent.submit(name.closest("form")!);
    expect(state.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        firstName: "Server",
        expectedProfileVersion: 8,
      }),
    );
  } finally {
    client.clear();
    state.fetchAccounts.mockReset();
  }
});

it("keeps account Reload distinct from writes and preserves the draft after a failed read", async () => {
  state.error = { message: "Conflict", data: { code: "CONFLICT" } };
  let reject!: (error: Error) => void;
  state.fetchAccounts.mockReturnValue(
    new Promise((_, fail) => {
      reject = fail;
    }),
  );
  render(editor("account", vi.fn()));
  const name = screen.getByLabelText<HTMLInputElement>("First Name Required");
  fireEvent.change(name, { target: { value: "Keep this draft" } });
  fireEvent.click(
    screen.getByRole("button", { name: en.accountProfile.reloadIdentity }),
  );
  expect(name.matches(":disabled")).toBe(true);
  expect(state.fetchAccounts).toHaveBeenCalledWith(undefined, { staleTime: 0 });
  fireEvent.submit(name.closest("form")!);
  expect(state.mutate).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("false");
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Close" }).disabled,
  ).toBe(false);
  await act(async () => {
    reject(new Error("Reload unavailable"));
  });
  expect(screen.getByText("Reload unavailable")).toBeTruthy();
  expect(name.value).toBe("Keep this draft");
  expect(name.matches(":disabled")).toBe(false);
  expect(state.reset).not.toHaveBeenCalled();
  fireEvent.submit(name.closest("form")!);
  expect(state.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      firstName: "Keep this draft",
      expectedProfileVersion: 7,
    }),
  );
});

it.each(["subjects", "slots"] as const)(
  "shows a retryable %s dependency failure instead of a blank editor",
  async (dependency) => {
    state[dependency] = undefined;
    if (dependency === "subjects") state.subjectError = { message: "offline" };
    else state.slotError = { message: "offline" };
    const view = render(editor("tutee", vi.fn()));
    expect(screen.getByRole("alert").textContent).toContain(
      en.uiPatterns.loadFailed,
    );
    expect(screen.queryByLabelText("First Name Required")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
    expect(state.retrySubjects).toHaveBeenCalledOnce();
    expect(state.retrySlots).toHaveBeenCalledOnce();
    state.subjects = [];
    state.slots = [];
    state.subjectError = null;
    state.slotError = null;
    view.rerender(editor("tutee", vi.fn()));
    expect(screen.getByLabelText("First Name Required")).toBeTruthy();
  },
);

it("keeps an edited tutee draft visible during a failed dependency refresh", () => {
  const close = vi.fn();
  const view = render(editor("tutee", close));
  fireEvent.change(screen.getByLabelText("First Name Required"), {
    target: { value: "Unsaved" },
  });
  state.subjectError = { message: "offline" };
  view.rerender(editor("tutee", close));
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(
    screen.getByLabelText<HTMLInputElement>("First Name Required").value,
  ).toBe("Unsaved");
});
// The historical editor must retain its audit boundary after moving under dialog context.
it.each(["historical", "corrected", "preserved"] as const)(
  "keeps %s academic evidence out of a contact/profile write",
  (kind) => {
    const historicalRow = {
      ...row,
      user: null,
      historical: kind === "historical",
      historicalGrade: kind === "preserved",
      enrollmentCorrection: kind === "corrected" ? { rawGrade: "G8" } : null,
      gradeLevel: "初三",
    } as unknown as ComponentProps<typeof TuteeEditor>["row"];
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <TuteeEditor row={historicalRow} onClose={vi.fn()} />
      </NextIntlClientProvider>,
    );
    expect(
      screen.getByText(en.historicalAcademics.HISTORICAL_EDITOR_REQUIRED),
    ).toBeTruthy();
    const form = screen.getByLabelText("First Name Required").closest("form")!;
    expect(form.querySelector('[name="grade"]')).toBeNull();
    fireEvent.change(screen.getByLabelText(en.profileCorrection.phone), {
      target: { value: "123456" },
    });
    fireEvent.submit(form);
    const payload = state.mutate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.phone).toBe("123456");
    expect(payload).not.toHaveProperty("gradeLevel");
    expect(payload).not.toHaveProperty("academicallyGraduated");
    expect(payload.expectedUpdatedAt).toBe(row.updatedAt);
  },
);

it.each(["ARCHIVED", "GRADUATED", "TRANSFERRED", "corrected"] as const)(
  "omits %s tutor academics from contact controls and payload",
  (kind) => {
    const tutorRow = {
      ...row,
      user: null,
      status: kind === "corrected" ? "ACTIVE" : kind,
      historicalGrade: true,
      gradeLevel: 9,
    } as unknown as ComponentProps<typeof TutorProfileEditor>["row"];
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <TutorProfileEditor row={tutorRow} onClose={vi.fn()} />
      </NextIntlClientProvider>,
    );
    const form = screen.getByLabelText("First Name Required").closest("form")!;
    expect(form.querySelector('[name="grade"]')).toBeNull();
    expect(
      screen.getByText(en.historicalAcademics.HISTORICAL_EDITOR_REQUIRED),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText(en.admin.tutors.colEmail), {
      target: { value: "archive-contact@example.test" },
    });
    fireEvent.submit(form);
    const payload = state.mutate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.email).toBe("archive-contact@example.test");
    expect(payload).not.toHaveProperty("gradeLevel");
    expect(payload).not.toHaveProperty("academicallyGraduated");
    expect(payload.expectedUpdatedAt).toBe(row.updatedAt);
  },
);

it.each(["tutor", "tutee"] as const)(
  "keeps linked current %s academics separate from protected historical evidence",
  (kind) => {
    const Editor = kind === "tutor" ? TutorProfileEditor : TuteeEditor;
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <Editor
          row={
            {
              ...row,
              historical: false,
              historicalGrade: true,
              enrollmentCorrection: null,
            } as unknown as ComponentProps<typeof TutorProfileEditor>["row"] &
              ComponentProps<typeof TuteeEditor>["row"]
          }
          onClose={vi.fn()}
        />
      </NextIntlClientProvider>,
    );
    const form = screen.getByLabelText("First Name Required").closest("form")!;
    expect(form.querySelector('[name="grade"]')).toBeNull();
    expect(screen.getByLabelText("Independent academic draft")).toBeTruthy();
    expect(
      screen.getByText(en.historicalAcademics.HISTORICAL_EDITOR_REQUIRED),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText("First Name Required"), {
      target: { value: "Updated" },
    });
    fireEvent.submit(form);
    expect(state.mutate.mock.calls[0]?.[0]).toMatchObject({
      firstName: "Updated",
    });
    expect(state.mutate.mock.calls[0]?.[0]).not.toHaveProperty("gradeLevel");
    expect(state.mutate.mock.calls[0]?.[0]).not.toHaveProperty(
      "academicallyGraduated",
    );
  },
);
