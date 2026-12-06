// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import { academicSummary } from "~/lib/academics";
import { DEFAULT_NAME_FIELDS } from "~/lib/name-field-policy";
import { ProfileCompletionGate } from "./profile-completion-gate";

const mocks = vi.hoisted(() => ({
  path: "/dashboard",
  search: "",
  refresh: vi.fn(),
  signOut: vi.fn<() => Promise<void>>(async () => undefined),
  queryData: null as Record<string, unknown> | null,
  queryError: null as { message: string; data?: { code?: string } } | null,
  refetch: vi.fn(),
  fetchCompletion: vi.fn(),
  invalidate: vi.fn(),
  mutate: vi.fn(),
  reset: vi.fn(),
  mutationPending: false,
  mutationError: null as { message: string; data?: { code?: string } } | null,
  onSuccess: undefined as
    | ((result?: { ok: boolean; released?: number }) => Promise<void>)
    | undefined,
  onSettled: undefined as (() => void) | undefined,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.path,
  useRouter: () => ({ refresh: mocks.refresh }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));

vi.mock("~/app/_actions/auth", () => ({
  signOutAction: async () => {
    await mocks.signOut();
  },
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      account: {
        profileCompletion: {
          invalidate: mocks.invalidate,
          fetch: mocks.fetchCompletion,
        },
        me: { invalidate: mocks.invalidate },
      },
      tutor: {
        me: { invalidate: mocks.invalidate },
        myProfile: { invalidate: mocks.invalidate },
        myAvailability: { invalidate: mocks.invalidate },
        workloadPreference: { invalidate: mocks.invalidate },
        myPairings: { invalidate: mocks.invalidate },
        schedule: { invalidate: mocks.invalidate },
      },
      admin: {
        assignmentWorkloads: { invalidate: mocks.invalidate },
      },
      studentWorkflow: {
        tutorRoster: { invalidate: mocks.invalidate },
      },
      sessionPlanning: {
        agenda: { invalidate: mocks.invalidate },
      },
      pairingGroups: {
        mine: { invalidate: mocks.invalidate },
      },
    }),
    account: {
      profileCompletion: {
        useQuery: () => ({
          data: mocks.queryData,
          error: mocks.queryError,
          isFetching: false,
          refetch: mocks.refetch,
        }),
      },
      completeRequiredProfile: {
        useMutation: (options?: {
          onSuccess?: (result?: {
            ok: boolean;
            released?: number;
          }) => Promise<void>;
          onSettled?: () => void;
        }) => {
          mocks.onSuccess = options?.onSuccess;
          mocks.onSettled = options?.onSettled;
          return {
            mutate: mocks.mutate,
            reset: mocks.reset,
            isPending: mocks.mutationPending,
            error: mocks.mutationError,
          };
        },
      },
    },
  },
}));

function incompleteTutorSnapshot(
  overrides: Partial<Record<string, unknown>> = {},
) {
  return {
    complete: false,
    missing: [
      "username",
      "name",
      "academics",
      "availability",
      "preferredSessions",
    ],
    userId: "user-1",
    linkedTutorId: "tutor-1",
    role: "TUTOR",
    profileVersion: 3,
    username: null,
    suggestedUsername: null,
    names: {
      firstName: "",
      lastName: "",
      preferredName: "",
      alternativeNames: "",
    },
    legacyName: null,
    nameFieldPolicy: DEFAULT_NAME_FIELDS,
    academic: academicSummary(null, "26-27"),
    currentSchoolYear: "26-27",
    offeredGrades: [9, 10, 11, 12],
    tutor: {
      id: "tutor-1",
      workloadPreferenceVersion: 0,
      preferredAssignedBlocks: 1,
      slots: [
        {
          id: "slot-mon-a",
          label: "Mon block A",
          dayOfWeek: 1,
          startMin: 930,
          endMin: 990,
        },
        {
          id: "slot-wed-a",
          label: "Wed block A",
          dayOfWeek: 3,
          startMin: 960,
          endMin: 1020,
        },
      ],
      selectedSlotIds: [],
    },
    ...overrides,
  };
}

function renderGate(deferred = false) {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileCompletionGate deferred={deferred} />
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.path = "/dashboard";
  mocks.search = "";
  mocks.queryData = incompleteTutorSnapshot();
  mocks.queryError = null;
  mocks.mutationPending = false;
  mocks.mutationError = null;
  mocks.invalidate.mockResolvedValue(undefined);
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

afterEach(() => {
  cleanup();
});

it("auto-opens a non-dismissible dialog, keeps Proceed grey until all required fields are filled, then submits", () => {
  renderGate();
  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("closedby")).toBe("none");
  expect(
    within(dialog).getByRole("heading", {
      name: en.profileCompletion.title,
    }),
  ).toBeTruthy();

  // Escape and cancel cannot dismiss the dialog while idle.
  expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
  const cancel = new Event("cancel", { cancelable: true });
  fireEvent(dialog, cancel);
  expect(cancel.defaultPrevented).toBe(true);
  expect(screen.getByRole("dialog")).toBe(dialog);

  // Proceed starts disabled and grey.
  const initialProceed = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: en.profileCompletion.proceed,
  });
  expect(initialProceed.disabled).toBe(true);
  expect(initialProceed.className).toContain("bg-slate-200");

  // Fill Username.
  fireEvent.change(within(dialog).getByLabelText(/^Username/), {
    target: { value: "achen28" },
  });
  expect(
    within(dialog).getByRole<HTMLButtonElement>("button", {
      name: en.profileCompletion.proceed,
    }).disabled,
  ).toBe(true);

  // Fill required First Name.
  fireEvent.change(within(dialog).getByLabelText(/^First Name/), {
    target: { value: "Alice" },
  });
  expect(
    within(dialog).getByRole<HTMLButtonElement>("button", {
      name: en.profileCompletion.proceed,
    }).disabled,
  ).toBe(true);

  // Fill Academic Details (Grade 11).
  fireEvent.change(within(dialog).getByLabelText(/^Reported Grade/), {
    target: { value: "11" },
  });
  expect(
    within(dialog).getByRole<HTMLButtonElement>("button", {
      name: en.profileCompletion.proceed,
    }).disabled,
  ).toBe(true);

  // Select a Time Availability slot.
  fireEvent.click(within(dialog).getByRole("button", { name: /Mon block A/ }));
  expect(
    within(dialog).getByRole<HTMLButtonElement>("button", {
      name: en.profileCompletion.proceed,
    }).disabled,
  ).toBe(true);

  // Select Preferred Sessions -> Proceed lights up as primary and enables!
  fireEvent.click(within(dialog).getByRole("button", { name: "2" }));
  const enabledProceed = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: en.profileCompletion.proceed,
  });
  expect(enabledProceed.disabled).toBe(false);
  expect(enabledProceed.className).toContain("btn-primary");

  fireEvent.click(enabledProceed);
  expect(mocks.mutate).toHaveBeenCalledOnce();
  expect(mocks.mutate).toHaveBeenCalledWith({
    expectedProfileVersion: 3,
    expectedWorkloadVersion: 0,
    username: "achen28",
    name: {
      firstName: "Alice",
      lastName: "",
      preferredName: null,
      alternativeNames: null,
    },
    academics: {
      status: "REPORTED",
      gradeLevel: 11,
      expectedSchoolYear: "26-27",
    },
    availability: {
      slotIds: ["slot-mon-a"],
    },
    preferredSessions: 2,
  });
});

it("keeps Sign Out accessible as an escape hatch while idle", () => {
  renderGate();
  fireEvent.click(screen.getByRole("button", { name: en.workflow.signOut }));
  expect(mocks.signOut).toHaveBeenCalledOnce();
});

it("renders only missing fields when only tutor availability and preferred sessions are incomplete", () => {
  mocks.queryData = incompleteTutorSnapshot({
    missing: ["availability", "preferredSessions"],
    username: "achen28",
    names: {
      firstName: "Alice",
      lastName: "Chen",
      preferredName: "",
      alternativeNames: "",
    },
    academic: academicSummary(
      {
        status: "REPORTED",
        gradeLevel: 11,
        rawGrade: null,
        schoolYear: "26-27",
        confirmedAt: new Date("2026-09-01T00:00:00Z"),
        reconfirmRequired: false,
      },
      "26-27",
    ),
  });
  renderGate();
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).queryByLabelText(/^Username/)).toBeNull();
  expect(within(dialog).queryByLabelText(/^First Name/)).toBeNull();
  expect(within(dialog).queryByLabelText(/^Reported Grade/)).toBeNull();
  expect(
    within(dialog).getByRole("button", { name: /Mon block A/ }),
  ).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "0" })).toBeTruthy();
  expect(
    within(dialog).getByText(en.profileCompletion.selectPreferredSessions),
  ).toBeTruthy();
});

it("retains the draft on CONFLICT and offers Reload to adopt fresh versions", async () => {
  mocks.queryData = incompleteTutorSnapshot({ missing: ["username"] });
  mocks.mutationError = {
    message: "That username is already taken.",
    data: { code: "CONFLICT" },
  };
  mocks.fetchCompletion.mockResolvedValue(
    incompleteTutorSnapshot({ missing: ["username"], profileVersion: 5 }),
  );
  renderGate();
  const input = screen.getByLabelText<HTMLInputElement>(/^Username/);
  fireEvent.change(input, { target: { value: "takenname" } });
  expect(screen.getByRole("alert").textContent).toContain(
    "That username is already taken.",
  );
  expect(input.value).toBe("takenname");

  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.profileCompletion.reload }),
    );
  });
  expect(mocks.fetchCompletion).toHaveBeenCalledOnce();
  expect(mocks.reset).toHaveBeenCalled();
});

it("recovers an accepted write whose refresh fails through read-only Retry refresh without replaying the mutation", async () => {
  mocks.queryData = incompleteTutorSnapshot({ missing: ["preferredSessions"] });
  mocks.invalidate.mockRejectedValueOnce(new Error("Network offline"));
  renderGate();
  fireEvent.click(screen.getByRole("button", { name: "2" }));
  fireEvent.click(
    screen.getByRole("button", { name: en.profileCompletion.proceed }),
  );
  expect(mocks.mutate).toHaveBeenCalledTimes(1);

  await act(async () => {
    await mocks.onSuccess?.({ ok: true, released: 0 });
  });
  expect(screen.getByRole("alert").textContent).toContain(
    en.profileCompletion.refreshFailed,
  );
  const retry = screen.getByRole("button", {
    name: en.profileCompletion.retryRefresh,
  });
  mocks.invalidate.mockResolvedValue(undefined);
  await act(async () => {
    fireEvent.click(retry);
  });
  // Read-only recovery never replays completeRequiredProfile.
  expect(mocks.mutate).toHaveBeenCalledTimes(1);
  expect(mocks.refresh).toHaveBeenCalledOnce();
});

it("skips bypass routes, deferred state, and already-complete accounts", () => {
  mocks.path = "/onboarding/email";
  const view = renderGate();
  expect(screen.queryByRole("dialog")).toBeNull();

  mocks.path = "/dashboard";
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileCompletionGate deferred={true} />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("dialog")).toBeNull();

  mocks.queryData = incompleteTutorSnapshot({ complete: true, missing: [] });
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileCompletionGate deferred={false} />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("maintains selected time-slot contrast and uses shared warning notice / access denial handling", () => {
  mocks.queryData = incompleteTutorSnapshot({ missing: ["availability"] });
  const view = renderGate();
  const slotButton = screen.getByRole("button", { name: /Mon block A/ });
  const timeSpan = within(slotButton).getByText(/15:30–16:30/);
  expect(timeSpan.className).toContain("text-slate-600");
  fireEvent.click(slotButton);
  expect(timeSpan.className).toContain("text-current");
  expect(timeSpan.className).not.toContain("text-slate-500");

  mocks.queryData = null;
  mocks.queryError = {
    message: "Temporary failure",
    data: { code: "INTERNAL_SERVER_ERROR" },
  };
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileCompletionGate deferred={false} />
    </NextIntlClientProvider>,
  );
  const notice = screen.getByRole("status");
  expect(notice.closest("aside")).toBeTruthy();
  expect(notice.className).toContain("text-amber-900");
  expect(notice.textContent).toContain(en.profileCompletion.loadError);
  fireEvent.click(screen.getByRole("button", { name: en.profileCompletion.retry }));
  expect(mocks.refetch).toHaveBeenCalledOnce();

  mocks.queryError = {
    message: "Access denied",
    data: { code: "FORBIDDEN" },
  };
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileCompletionGate deferred={false} />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});
