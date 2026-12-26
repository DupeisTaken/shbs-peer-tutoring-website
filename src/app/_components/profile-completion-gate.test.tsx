// @vitest-environment jsdom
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
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import { academicSummary } from "~/lib/academics";
import { DEFAULT_NAME_FIELDS } from "~/lib/name-field-policy";
import { ProfileCompletionGate } from "./profile-completion-gate";

const mocks = vi.hoisted(() => ({
  path: "/dashboard",
  search: "",
  refresh: vi.fn(),
  setLocale: vi.fn(async (_locale: string) => undefined),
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

vi.mock("~/app/_actions/locale", () => ({
  setLocale: (locale: string) => mocks.setLocale(locale),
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

it("auto-opens a non-dismissible dialog, keeps Proceed enabled to highlight missing fields with warnings, then submits once complete", () => {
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

  // Proceed stays enabled as a primary action so clicking it diagnoses missing fields.
  const proceed = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: en.profileCompletion.proceed,
  });
  expect(proceed.disabled).toBe(false);
  expect(proceed.className).toContain("btn-primary");

  // Clicking Proceed before filling required fields must not submit, and highlights missing boxes + warnings.
  fireEvent.click(proceed);
  expect(mocks.mutate).not.toHaveBeenCalled();
  const usernameInput = within(dialog).getByLabelText<HTMLInputElement>(/^Username/);
  const firstNameInput = within(dialog).getByLabelText<HTMLInputElement>(/^First Name/);
  const gradeSelect = within(dialog).getByLabelText<HTMLSelectElement>(/^Reported Grade/);
  expect(usernameInput.getAttribute("aria-invalid")).toBe("true");
  expect(firstNameInput.getAttribute("aria-invalid")).toBe("true");
  expect(gradeSelect.getAttribute("aria-invalid")).toBe("true");
  expect(within(dialog).getByText(en.formValidation.enterUsername)).toBeTruthy();
  expect(within(dialog).getByText(en.formValidation.enterFirstName)).toBeTruthy();
  expect(within(dialog).getByText(en.formValidation.selectGrade)).toBeTruthy();
  expect(dialog.querySelectorAll('[data-invalid="true"]').length).toBe(2);

  // Fill Username -> highlight clears for username, remaining sections still block submit.
  fireEvent.change(usernameInput, {
    target: { value: "achen28" },
  });
  expect(usernameInput.getAttribute("aria-invalid")).toBeNull();
  fireEvent.click(proceed);
  expect(mocks.mutate).not.toHaveBeenCalled();

  // Fill required First Name.
  fireEvent.change(firstNameInput, {
    target: { value: "Alice" },
  });
  expect(firstNameInput.getAttribute("aria-invalid")).toBeNull();

  // Fill Academic Details (Grade 11).
  fireEvent.change(gradeSelect, {
    target: { value: "11" },
  });
  expect(gradeSelect.getAttribute("aria-invalid")).toBeNull();

  // Select a Time Availability slot.
  fireEvent.click(within(dialog).getByRole("button", { name: /Mon block A/ }));
  expect(dialog.querySelectorAll('[data-invalid="true"]').length).toBe(1);

  // Select Preferred Sessions -> all highlights clear and Proceed submits!
  fireEvent.click(within(dialog).getByRole("button", { name: "2" }));
  expect(dialog.querySelectorAll('[data-invalid="true"]').length).toBe(0);

  fireEvent.click(proceed);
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

it("renders an interactive LanguageSwitcher inside the non-dismissible dialog header", async () => {
  renderGate();
  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("closedby")).toBe("none");

  const switcher = within(dialog).getByRole<HTMLSelectElement>("combobox", {
    name: en.common.language,
  });
  expect(switcher.value).toBe("en");
  expect(switcher.className).toContain("h-11");
  expect(switcher.className).toContain("lg:h-8");

  fireEvent.change(switcher, { target: { value: "zh" } });
  await waitFor(() => {
    expect(mocks.setLocale).toHaveBeenCalledWith("zh");
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });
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

it("allows unsplit legacyName users to satisfy another required name field without overwriting legacyName", () => {
  mocks.queryData = incompleteTutorSnapshot({
    missing: ["name"],
    username: "achen28",
    legacyName: "Alice Chen",
    names: {
      firstName: "",
      lastName: "",
      preferredName: "",
      alternativeNames: "",
    },
    nameFieldPolicy: {
      firstName: "required",
      lastName: "optional",
      preferredName: "optional",
      alternativeNames: "required",
    },
  });
  renderGate();
  const dialog = screen.getByRole("dialog");
  const proceed = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: en.profileCompletion.proceed,
  });

  // Before filling alternativeNames, Proceed blocks and flags only alternativeNames (not firstName)
  fireEvent.click(proceed);
  expect(mocks.mutate).not.toHaveBeenCalled();
  const firstNameInput = within(dialog).getByLabelText<HTMLInputElement>(
    /^First Name/,
  );
  const altNameInput = within(dialog).getByLabelText<HTMLInputElement>(
    /^Name in Another Language/,
  );
  expect(firstNameInput.getAttribute("aria-invalid")).toBeNull();
  expect(altNameInput.getAttribute("aria-invalid")).toBe("true");

  // Filling alternativeNames while leaving firstName blank marks the draft ready and submits
  fireEvent.change(altNameInput, { target: { value: "陈爱丽" } });
  expect(altNameInput.getAttribute("aria-invalid")).toBeNull();
  fireEvent.click(proceed);
  expect(mocks.mutate).toHaveBeenCalledOnce();
  expect(mocks.mutate).toHaveBeenCalledWith({
    expectedProfileVersion: 3,
    name: {
      firstName: "",
      lastName: "",
      preferredName: null,
      alternativeNames: "陈爱丽",
    },
  });
});

it("sets autoComplete=username, wires availability error via aria-describedby, and uses open:flex layout with ScrollCueContainer", () => {
  renderGate();
  const dialog = screen.getByRole("dialog");
  expect(dialog.className).toContain("open:flex");
  expect(dialog.className).toContain("open:flex-col");
  expect(dialog.querySelector("[data-scroll-viewport]")).toBeTruthy();

  const usernameInput = within(dialog).getByLabelText<HTMLInputElement>(
    /^Username/,
  );
  expect(usernameInput.getAttribute("autocomplete")).toBe("username");

  const proceed = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: en.profileCompletion.proceed,
  });
  fireEvent.click(proceed);

  const availabilityGroup = within(dialog).getByRole("group", {
    name: en.profileCompletion.sections.availability,
  });
  expect(availabilityGroup.getAttribute("data-invalid")).toBe("true");
  const errorEl = within(availabilityGroup)
    .getByText(en.profileCompletion.selectAtLeastOneSlot)
    .closest("p")!;
  expect(errorEl.id).toBeTruthy();
  expect(availabilityGroup.getAttribute("aria-describedby")).toContain(
    errorEl.id,
  );
});

it("suppresses search-only refetches for enumerated presentation params while refreshing on semantic query transitions", async () => {
  mocks.queryData = incompleteTutorSnapshot({ complete: true, missing: [] });
  const view = renderGate();
  await act(async () => undefined);
  expect(mocks.refetch).not.toHaveBeenCalled();

  mocks.search = "sort=name&page=2&q=alice";
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileCompletionGate />
    </NextIntlClientProvider>,
  );
  await act(async () => undefined);
  expect(mocks.refetch).not.toHaveBeenCalled();

  mocks.search = "sort=name&page=2&q=alice&panel=people";
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileCompletionGate />
    </NextIntlClientProvider>,
  );
  await act(async () => undefined);
  expect(mocks.refetch).toHaveBeenCalledTimes(1);
});
