/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { TutorProfileEditor } from "./tutor-profile-editor";
import type { RouterOutputs } from "~/trpc/react";
import messages from "../../../messages/en.json";

const state = vi.hoisted(() => ({
  save: vi.fn(),
  error: null as { message: string } | null,
  isHead: true,
  combine: vi.fn(),
  finalize: vi.fn(),
  candidates: vi.fn(),
  invitationStatus: vi.fn(),
  invite: vi.fn(),
  cancelInvitation: vi.fn(),
}));
vi.mock("~/trpc/react", async () => {
  const { useMutation, useQuery } = await import("@tanstack/react-query");
  // Mount the real sibling controllers, including their unconditional mutation
  // registrations. Query enablement and asynchronous mutation state stay real.
  const mutation = (fn: (input: unknown) => unknown) => ({
    useMutation: (
      options: {
        onSuccess?: () => void | Promise<void>;
        onError?: (error: Error) => void;
        onSettled?: () => void;
      } = {},
    ) =>
      useMutation({
        mutationFn: async (input: unknown) => fn(input),
        retry: false,
        ...options,
      }),
  });
  return {
    api: {
      useUtils: () => ({
        admin: {
          tutors: {
            invalidate: vi.fn().mockResolvedValue(undefined),
            fetch: vi.fn().mockResolvedValue([row]),
          },
          tutees: { invalidate: vi.fn().mockResolvedValue(undefined) },
          accounts: { invalidate: vi.fn().mockResolvedValue(undefined) },
        },
      }),
      admin: {
        updateTutor: {
          useMutation: () => ({
            mutate: state.save,
            mutateAsync: state.save,
            error: state.error,
            isPending: false,
          }),
        },
      },
      tutorHistory: {
        permissions: {
          useQuery: () => ({ data: { canLink: true, canCorrectOwnership: state.isHead } }),
        },
      },
      personCombine: {
        candidates: {
          useQuery: (input: unknown, options: { enabled: boolean }) =>
            useQuery({
              queryKey: ["personCombine.candidates", input],
              queryFn: async () =>
                (await state.candidates(
                  input,
                )) as RouterOutputs["personCombine"]["candidates"],
              ...options,
            }),
        },
        combine: mutation(state.combine),
        finalize: mutation(state.finalize),
      },
      tuteeHistory: {
        exactInvitationStatus: {
          useQuery: (
            input: unknown,
            options: {
              enabled: boolean;
              gcTime: number;
              refetchOnMount: "always";
            },
          ) =>
            useQuery({
              queryKey: ["tuteeHistory.exactInvitationStatus", input],
              queryFn: async () =>
                (await state.invitationStatus(
                  input,
                )) as RouterOutputs["tuteeHistory"]["exactInvitationStatus"],
              ...options,
            }),
        },
        inviteExact: mutation(state.invite),
        cancelExactInvitation: mutation(state.cancelInvitation),
      },
      program: {
        ...(
          await import("~/test/name-field-policy-fixtures")
        ).nameFieldPolicyQueries(),
        profilePolicy: {
          useQuery: () => ({
            data: { offeredGrades: [10, 11, 12], currentSchoolYear: "26-27" },
          }),
        },
      },
    },
  };
});
vi.mock("./profile-dialog", () => ({
  ProfileDialog: ({
    children,
    tone,
  }: {
    children: ReactNode;
    tone?: string;
  }) => (
    <div role="dialog" data-tone={tone}>
      {children}
    </div>
  ),
}));
vi.mock("./academic-profile", () => ({ AcademicPanel: () => null }));
const row = {
  id: "past-tutor",
  updatedAt: new Date("2026-09-01"),
  englishName: "Past Tutor",
  firstName: "Past",
  lastName: "Tutor",
  username: "pasttutor",
  email: null,
  gradeLevel: 10,
  academicallyGraduated: false,
  status: "ARCHIVED",
  user: null,
} as RouterOutputs["admin"]["tutors"][number];
let queryClient: QueryClient | undefined;
function mount(isHead = true, tutor = row) {
  state.isHead = isHead;
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" messages={messages}>
        <TutorProfileEditor row={tutor} canEditUsername={isHead} onClose={vi.fn()} />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  state.save.mockReset();
  state.error = null;
  state.combine.mockReset();
  state.finalize.mockReset();
  state.candidates.mockReset().mockResolvedValue([]);
  state.invitationStatus.mockReset().mockResolvedValue(null);
  state.invite.mockReset();
  state.cancelInvitation.mockReset();
});
afterEach(() => {
  cleanup();
  queryClient?.clear();
});
// Unified identity review applies to every roster status. Exact-owner correction
// remains a separate historical-record operation authorized by the live reader.
it.each(["ARCHIVED", "GRADUATED", "TRANSFERRED", "ACTIVE"] as const)(
  "offers unified combination for a %s tutor with its exact source preselected",
  async (status) => {
    mount(true, { ...row, status });
    expect(state.candidates).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: messages.combineRecords.open }),
    );
    expect(screen.getByText("past-tutor")).toBeTruthy();
    expect(screen.getByText("Past Tutor", { selector: "td p" })).toBeTruthy();
    await waitFor(() =>
      expect(state.candidates).toHaveBeenCalledWith({ search: "" }),
    );
    expect(state.combine).not.toHaveBeenCalled();
    expect(state.finalize).not.toHaveBeenCalled();
    const correction = screen.queryByText(
      messages.combineRecords.correctOwner,
      {
        selector: "summary",
      },
    );
    if (status === "ACTIVE") expect(correction).toBeNull();
    else expect(correction).toBeTruthy();
  },
);
it("opens exact historical invitation inspection without grouping, finalizing or sending", async () => {
  mount();
  expect(state.invitationStatus).not.toHaveBeenCalled();
  const disclosure = screen
    .getByText(messages.combineRecords.historySetup, { selector: "summary" })
    .closest("details")!;
  disclosure.open = true;
  fireEvent(disclosure, new Event("toggle"));
  await waitFor(() =>
    expect(state.invitationStatus).toHaveBeenCalledWith({
      sources: [{ kind: "TUTOR", id: "past-tutor" }],
    }),
  );
  expect(
    screen.getByText(messages.historicalInvitation.recipient),
  ).toBeTruthy();
  expect(state.candidates).not.toHaveBeenCalled();
  expect(state.combine).not.toHaveBeenCalled();
  expect(state.finalize).not.toHaveBeenCalled();
  expect(state.invite).not.toHaveBeenCalled();
  expect(state.cancelInvitation).not.toHaveBeenCalled();
});
it("keeps exact historical-owner correction unavailable to ordinary staff", () => {
  mount(false);
  expect(
    screen.getByRole("button", { name: messages.combineRecords.open }),
  ).toBeTruthy();
  expect(
    screen.queryByText(messages.combineRecords.correctOwner, {
      selector: "summary",
    }),
  ).toBeNull();
});
it("saves an archived unlinked correction without an email and preserves status", () => {
  mount();
  fireEvent.change(screen.getByLabelText("First Name Required"), {
    target: { value: "Corrected" },
  });
  fireEvent.change(screen.getByLabelText("Last Name Optional"), {
    target: { value: "Tutor" },
  });
  fireEvent.change(screen.getByLabelText("Name in Another Language Optional"), {
    target: { value: "José García" },
  });
  fireEvent.change(screen.getByLabelText("Username"), {
    target: { value: "corrected93" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
  expect(state.save).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "past-tutor",
      expectedUpdatedAt: row.updatedAt,
      firstName: "Corrected",
      lastName: "Tutor",
      alternativeNames: "José García",
      username: "corrected93",
      email: null,
      gradeLevel: 10,
      status: "ARCHIVED",
    }),
  );
});
it("keeps ordinary staff username fields read-only and surfaces validation failures", () => {
  state.error = { message: "That username is already taken." };
  mount(false);
  expect(screen.getByLabelText<HTMLInputElement>("Username").readOnly).toBe(
    true,
  );
  expect(screen.getByRole("alert").textContent).toBe(
    "That username is already taken.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
  expect(state.save.mock.calls[0]?.[0]).not.toHaveProperty("username");
});
it("keeps linked email changes read-only and does not send legacy academic edits", () => {
  mount(true, {
    ...row,
    user: { id: "linked", email: "linked@example.test" },
  } as typeof row);
  expect(screen.getByLabelText<HTMLInputElement>(/^Email/).readOnly).toBe(true);
  expect(screen.queryByLabelText("Username")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
  expect(state.save.mock.calls[0]?.[0]).not.toHaveProperty("gradeLevel");
  expect(state.save.mock.calls[0]?.[0]).not.toHaveProperty("username");
});
it("routes status overrides through a warning review with deliberation pause and required reason", async () => {
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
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
  state.save.mockResolvedValue({ ok: true });
  mount();
  expect(screen.getByRole("dialog").getAttribute("data-tone")).toBe("warning");
  expect(
    screen.getByText(messages.admin.interventions.staffProfileNotice),
  ).toBeTruthy();
  fireEvent.change(screen.getByLabelText(messages.admin.tutors.colStatus), {
    target: { value: "ACTIVE" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
  expect(state.save).not.toHaveBeenCalled();
  const reviewDialog = screen.getByRole("dialog", {
    name: messages.admin.interventions.confirmSaveProfileTitle,
  });
  expect(reviewDialog.getAttribute("data-tone")).toBe("warning");
  expect(
    within(reviewDialog).getByRole<HTMLButtonElement>("button", {
      name: messages.workflow.wait.replace("{seconds}", "3"),
    }).disabled,
  ).toBe(true);
  act(() => {
    now += 3_000;
    fireEvent.focus(window);
  });
  const confirm = within(reviewDialog).getByRole<HTMLButtonElement>("button", {
    name: messages.accountProfile.save,
  });
  expect(confirm.disabled).toBe(true);
  fireEvent.change(within(reviewDialog).getByRole("textbox"), {
    target: { value: "Reinstating verified returning tutor" },
  });
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(state.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "past-tutor",
        status: "ACTIVE",
        reason: "Reinstating verified returning tutor",
      }),
    ),
  );
  vi.restoreAllMocks();
});

it("shows inline aria-invalid FieldError and focuses email on invalid email instead of silent dead-click (#1220)", () => {
  mount();
  const emailInput = screen.getByLabelText<HTMLInputElement>(
    messages.admin.tutors.colEmail,
  );
  fireEvent.change(emailInput, { target: { value: "not-an-email" } });
  fireEvent.click(screen.getByRole("button", { name: "Save profile" }));
  expect(state.save).not.toHaveBeenCalled();
  expect(emailInput.getAttribute("aria-invalid")).toBe("true");
  expect(
    screen.getByText(messages.formValidation.enterValidEmail),
  ).toBeTruthy();
});
