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
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import en from "../../../messages/en.json";
import { SubjectAvailability } from "./subject-availability";
import { createTestQueryClient } from "~/test/query-client";
const mocks = vi.hoisted(() => ({
  options: vi.fn(),
  qualify: vi.fn(),
  willing: vi.fn(),
  willingOnSuccess: undefined as undefined | (() => Promise<void> | void),
  invalidate: vi.fn(),
  invalidateMySubjects: vi.fn(),
  invalidateMine: vi.fn(),
  invalidateTutors: vi.fn(),
  invalidateQualMine: vi.fn(),
  invalidateInterviewOptions: vi.fn(),
  invalidateTutorDetails: vi.fn(),
}));
vi.mock("@trpc/react-query", () => ({
  getQueryKey: () => ["subject-options"],
}));
let client: QueryClient;
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      subjectAvailability: {
        options: { invalidate: mocks.invalidate },
        mySubjects: { invalidate: mocks.invalidateMySubjects },
        mine: { invalidate: mocks.invalidateMine },
      },
      admin: {
        subjectEligibility: { invalidate: mocks.invalidate },
        tutors: { invalidate: mocks.invalidateTutors },
      },
      qualificationApplication: {
        mine: { invalidate: mocks.invalidateQualMine },
      },
      interviewManagement: {
        options: { invalidate: mocks.invalidateInterviewOptions },
      },
      tutorDetails: { invalidate: mocks.invalidateTutorDetails },
    }),
    subjectAvailability: {
      options: { useQuery: mocks.options },
      setWillingness: {
        useMutation: (opts?: { onSuccess?: () => Promise<void> | void }) => {
          mocks.willingOnSuccess = opts?.onSuccess;
          return { mutate: mocks.willing };
        },
      },
    },
    interviewManagement: {
      qualify: {
        useMutation: () => ({
          mutate: mocks.qualify,
          mutateAsync: mocks.qualify,
        }),
      },
    },
  },
}));
beforeEach(() => {
  client = createTestQueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.clearAllMocks();
  mocks.options.mockReturnValue({
    data: {
      tutors: [
        { id: "t", englishName: "Tutor One", status: "ACTIVE", user: null },
      ],
      subjects: ["AP Math", "Math", "Biology"].map((name, i) => ({
        id: String(i),
        name,
        active: true,
        groupId: "g",
        group: { name: "Science" },
        level: null,
      })),
      qualifications: [{ tutorId: "t", subjectId: "0", status: "APPROVED" }],
      grants: [
        { tutorId: "t", sourceSubjectId: "0", subjectId: "0" },
        { tutorId: "t", sourceSubjectId: "0", subjectId: "1" },
      ],
      pendingRequests: [],
      willingness: [{ tutorId: "t", subjectId: "2", willing: true }],
    },
  });
});
afterEach(() => {
  cleanup();
  client.clear();
});
const content = () => (
  <QueryClientProvider client={client}>
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectAvailability />
    </NextIntlClientProvider>
  </QueryClientProvider>
);
const show = () => render(content());
it("shows separate willingness, qualification and recorded inheritance and mutates only intent", () => {
  show();
  fireEvent.click(
    screen.getByRole("button", { name: /Tutor One 2 qualified · 1 willing/ }),
  );
  const inheritedRow = within(screen.getByRole("article", { name: "Math" }));
  expect(inheritedRow.queryByRole("combobox")).toBeNull();
  expect(
    inheritedRow.queryByText("Recorded inheritance from: AP Math"),
  ).toBeNull();
  expect(inheritedRow.getByText("Not recorded")).toBeTruthy();
  const biology = within(screen.getByRole("article", { name: "Biology" }));
  expect(biology.getByText("Not qualified")).toBeTruthy();
  const trigger = inheritedRow.getByRole("button", { name: "Edit details" });
  trigger.focus();
  fireEvent.click(trigger);
  const inherited = within(screen.getByRole("dialog"));
  expect(
    inherited.getByText("Recorded inheritance from: AP Math"),
  ).toBeTruthy();
  expect(inherited.getByRole<HTMLSelectElement>("combobox").value).toBe(
    "UNKNOWN",
  );
  fireEvent.change(inherited.getByRole("combobox"), {
    target: { value: "YES" },
  });
  expect(mocks.willing).not.toHaveBeenCalled();
  fireEvent.click(
    inherited.getByRole("button", {
      name: en.admin.interventions.confirmWillingnessSave,
    }),
  );
  expect(mocks.willing).toHaveBeenCalledWith({
    tutorId: "t",
    subjectId: "1",
    willing: true,
  });
  expect(mocks.qualify).not.toHaveBeenCalled();
});
it("gates manual qualification approval behind a warning review with pause and required reason", async () => {
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  mocks.qualify.mockResolvedValue({ ok: true });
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
  show();
  fireEvent.click(screen.getByRole("button", { name: /Tutor One/ }));
  fireEvent.click(
    within(screen.getByRole("article", { name: "Biology" })).getByRole(
      "button",
      { name: "Edit details" },
    ),
  );
  const editorDialog = screen.getByRole("dialog");
  expect(editorDialog.getAttribute("data-tone")).toBe("warning");
  expect(
    within(editorDialog).getByText(
      en.admin.interventions.staffQualificationNotice,
    ),
  ).toBeTruthy();
  expect(
    within(editorDialog).getByText(
      en.admin.interventions.staffWillingnessNotice,
    ),
  ).toBeTruthy();
  fireEvent.click(
    within(editorDialog).getByRole("button", {
      name: en.subjectAvailability.approveSource,
    }),
  );
  expect(mocks.qualify).not.toHaveBeenCalled();
  const reviewDialog = screen.getByRole("dialog", {
    name: en.admin.interventions.confirmApproveQualTitle,
  });
  expect(reviewDialog.getAttribute("data-tone")).toBe("warning");
  expect(
    within(reviewDialog).getByRole<HTMLButtonElement>("button", {
      name: en.workflow.wait.replace("{seconds}", "3"),
    }).disabled,
  ).toBe(true);
  act(() => {
    now += 3_000;
    fireEvent.focus(window);
  });
  const confirm = within(reviewDialog).getByRole<HTMLButtonElement>("button", {
    name: en.subjectAvailability.approveSource,
  });
  expect(confirm.disabled).toBe(true);
  fireEvent.change(within(reviewDialog).getByRole("textbox"), {
    target: { value: "Verified faculty endorsement" },
  });
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(mocks.qualify).toHaveBeenCalledWith({
      tutorId: "t",
      subjectId: "2",
      qualified: true,
      reason: "Verified faculty endorsement",
    }),
  );
  vi.restoreAllMocks();
});
it("filters the qualified-and-willing intersection rather than either state alone", () => {
  show();
  fireEvent.change(screen.getByRole("combobox", { name: "Show subjects" }), {
    target: { value: "AVAILABLE" },
  });
  expect(
    screen.getByText("No tutors or subjects match these filters."),
  ).toBeTruthy();
});
it("keeps the on-demand editor open across filtering and restores its exact opener when still present", () => {
  show();
  fireEvent.click(screen.getByRole("button", { name: /Tutor One/ }));
  const trigger = within(
    screen.getByRole("article", { name: "Math" }),
  ).getByRole("button", { name: "Edit details" });
  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("button", { name: "Qualified" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }),
  );
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  fireEvent.change(screen.getByRole("combobox", { name: "Show subjects" }), {
    target: { value: "AVAILABLE" },
  });
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(
    within(screen.getByRole("dialog")).getByRole<HTMLSelectElement>("combobox")
      .value,
  ).toBe("UNKNOWN");
  expect(mocks.willing).not.toHaveBeenCalled();
});
it("surfaces loading and query errors", () => {
  mocks.options.mockReturnValue({});
  const view = show();
  expect(screen.getByRole("status")).toBeTruthy();
  view.unmount();
  mocks.options.mockReturnValue({ error: { message: "Access denied" } });
  show();
  expect(screen.getByRole("alert").textContent).toBe("Access denied");
});
it("retains cached content for transport recovery but latches denial until a successful read", () => {
  const result = mocks.options() as { data: unknown };
  const refetch = vi.fn();
  mocks.options.mockReturnValue({
    ...result,
    error: { message: "Transport failure" },
    refetch,
  });
  const view = show();
  expect(screen.getByRole("button", { name: /Tutor One/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
  expect(refetch).toHaveBeenCalledOnce();
  client.setQueryData(["subject-options"], result.data);
  mocks.options.mockReturnValue({
    ...result,
    error: { message: "Revoked", data: { code: "FORBIDDEN" } },
    refetch,
  });
  view.rerender(content());
  expect(screen.queryByRole("button", { name: /Tutor One/ })).toBeNull();
  expect(client.getQueryData(["subject-options"])).toBeUndefined();
  mocks.options.mockReturnValue({
    ...result,
    error: { message: "Offline" },
    refetch,
  });
  view.rerender(content());
  expect(screen.queryByRole("button", { name: /Tutor One/ })).toBeNull();
  mocks.options.mockReturnValue({
    ...result,
    isSuccess: true,
    isFetching: false,
    refetch,
  });
  view.rerender(content());
  expect(screen.getByRole("button", { name: /Tutor One/ })).toBeTruthy();
});

it("mounts mutually exclusive filters with explicit All only while expanded and clears via All or second click", () => {
  show();
  expect(screen.queryByRole("group")).toBeNull();
  const toggle = screen.getByRole("button", { name: /Tutor One/ });
  fireEvent.click(toggle);
  const filters = within(
    screen.getByRole("group", { name: "Subject filters for Tutor One" }),
  );
  expect(filters.getAllByRole("button")).toHaveLength(4);
  expect(
    filters.getByRole("button", { name: en.subjectAvailability.all, pressed: true }),
  ).toBeTruthy();
  fireEvent.click(filters.getByRole("button", { name: "Qualified" }));
  expect(screen.getAllByRole("article")).toHaveLength(2);
  fireEvent.click(
    filters.getByRole("button", { name: en.subjectAvailability.willing }),
  );
  expect(
    filters
      .getByRole("button", { name: "Qualified" })
      .getAttribute("aria-pressed"),
  ).toBe("false");
  expect(screen.getAllByRole("article")).toHaveLength(1);
  expect(screen.getByRole("article", { name: "Biology" })).toBeTruthy();
  fireEvent.click(
    filters.getByRole("button", { name: en.subjectAvailability.willing }),
  );
  expect(screen.getAllByRole("article")).toHaveLength(3);
  expect(
    filters.getByRole("button", { name: en.subjectAvailability.all, pressed: true }),
  ).toBeTruthy();
  fireEvent.click(filters.getByRole("button", { name: "Qualified" }));
  expect(screen.getAllByRole("article")).toHaveLength(2);
  fireEvent.click(
    filters.getByRole("button", { name: en.subjectAvailability.all }),
  );
  expect(screen.getAllByRole("article")).toHaveLength(3);
  fireEvent.click(toggle);
  expect(screen.queryByRole("group")).toBeNull();
});

it("includes pending direct approvals and open requests, retains an empty card, and isolates tutor filters", () => {
  const { data } = mocks.options() as {
    data: {
      tutors: Array<{
        id: string;
        englishName: string;
        status: string;
        user: null;
      }>;
      qualifications: Array<{
        tutorId: string;
        subjectId: string;
        status: string;
      }>;
      pendingRequests: Array<{
        requestedTutorId: string;
        requestedSubjectId: string;
      }>;
    };
  };
  data.tutors.push({
    id: "other",
    englishName: "Tutor Two",
    status: "ACTIVE",
    user: null,
  });
  data.qualifications.push({ tutorId: "t", subjectId: "1", status: "PENDING" });
  data.pendingRequests.push({ requestedTutorId: "t", requestedSubjectId: "2" });
  show();
  fireEvent.click(screen.getByRole("button", { name: /Tutor One/ }));
  fireEvent.click(screen.getByRole("button", { name: /Tutor Two/ }));
  const one = within(screen.getByRole("group", { name: /Tutor One/ }));
  const two = within(screen.getByRole("group", { name: /Tutor Two/ }));
  fireEvent.click(one.getByRole("button", { name: "Pending Review" }));
  expect(screen.getAllByRole("article")).toHaveLength(5);
  expect(
    two.getByRole("button", { name: en.subjectAvailability.all, pressed: true }),
  ).toBeTruthy();
  fireEvent.click(two.getByRole("button", { name: "Pending Review" }));
  expect(screen.getByText("No subjects match these filters.")).toBeTruthy();
  expect(screen.getAllByRole("article")).toHaveLength(2);
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Biology" },
  });
  expect(screen.getAllByRole("article")).toHaveLength(1);
});

it("invalidates tutor, qualification, willingness, and interview-options caches on willingness update (#1117)", async () => {
  for (const spy of [
    mocks.invalidate,
    mocks.invalidateMySubjects,
    mocks.invalidateMine,
    mocks.invalidateTutors,
    mocks.invalidateQualMine,
    mocks.invalidateInterviewOptions,
    mocks.invalidateTutorDetails,
  ]) {
    spy.mockReset().mockResolvedValue(undefined);
  }
  show();
  await act(async () => {
    await mocks.willingOnSuccess?.();
  });
  expect(mocks.invalidate).toHaveBeenCalledTimes(2);
  expect(mocks.invalidateMySubjects).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateMine).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateTutors).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateQualMine).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateInterviewOptions).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateTutorDetails).toHaveBeenCalledTimes(1);
});
