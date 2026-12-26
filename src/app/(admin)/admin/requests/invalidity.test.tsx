// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import { useState, type ReactNode } from "react";
import zh from "../../../../../messages/zh.json";
import en from "../../../../../messages/en.json";
import { SessionViewProvider } from "~/app/_components/session-view-state";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { StudentRequestBoard } from "./student-request-board";
import RequestsPage from "./page";
import type { RequestEmailOwner } from "./request-email-status";
import type * as RequestEmailStatusModule from "./request-email-status";

const mocks = vi.hoisted(() => ({
  survey: true,
  invalid: true,
  source: "SELF_SERVICE",
  assigned: false,
  verified: true,
  edited: false,
  legacyEmail: null as string | null,
  legacyUser: null as RequestEmailOwner | null,
  legacyOwner: null as RequestEmailOwner | null,
  unnamed: false,
  username: null as string | null,
  periodLoading: false,
  role: "HEAD",
  legacyReviewsDenied: false,
  constructDecline: vi.fn(),
  decline: vi.fn(),
  state: "OPEN",
  appealState: null as string | null,
  legacyAppeal: false,
  reviewState: null as string | null,
  currentVersion: 2,
  extraSubjects: [] as { id: string; name: string }[],
  pairings: null as
    | {
        id: string;
        subject: string;
        tutor: { englishName: string; user?: { username: string | null } };
      }[]
    | null,
  invalidateRequests: vi.fn(),
  invalidateTutees: vi.fn(),
  invalidatePairings: vi.fn(),
  unassign: vi.fn(),
  assign: vi.fn(),
  assignReset: vi.fn(),
  assignError: null as Error | null,
  assignSignup: vi.fn(),
  assignSignupReset: vi.fn(),
  legacySecondChoice: null as { id: string; name: string } | null,
  assignmentConfirm: null as ((overrideTicket?: string) => unknown) | null,
  assignmentCancel: null as (() => void) | null,
  timedConfirm: null as ((ticket: string) => unknown) | null,
  timedCancel: null as (() => void) | null,
  fetchRequests: vi.fn(),
  fetchTutees: vi.fn(),
  changeSurvey: vi.fn(),
  changeSignup: vi.fn(),
  requestEmailStatus: vi.fn(),
}));
vi.mock("./request-email-status", async (importOriginal) => {
  const actual = await importOriginal<typeof RequestEmailStatusModule>();
  return {
    ...actual,
    requestEmailStatus: (
      email: string | null | undefined,
      owner?: RequestEmailOwner | null,
    ) => {
      mocks.requestEmailStatus(email, owner);
      return actual.requestEmailStatus(email, owner);
    },
  };
});
vi.mock("~/app/_components/email-details", () => ({
  EmailDetails: () => null,
}));
vi.mock("~/app/_components/confirm-dialog", () => ({
  useDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock("~/app/_components/timed-action-dialog", () => ({
  // Keep review ownership and callbacks real; timing/native modality have their
  // own suites. A stable node reveals accidental card-child remounts on refresh.
  TimedActionDialog: ({
    target,
    title,
    children,
    busy,
    canConfirm = true,
    error,
    onConfirm,
    onCancel,
  }: {
    target: string;
    title: string;
    children?: ReactNode;
    busy?: boolean;
    canConfirm?: boolean;
    error?: string;
    onConfirm: (ticket: string) => unknown;
    onCancel: () => void;
  }) => {
    mocks.timedConfirm = onConfirm;
    mocks.timedCancel = onCancel;
    return (
      <div
        role="dialog"
        aria-label={title}
        data-target={target}
        aria-busy={busy}
      >
        {children}
        {error && <p role="alert">{error}</p>}
        <button
          disabled={Boolean(busy) || !canConfirm}
          onClick={() =>
            void Promise.resolve(onConfirm("release-ticket")).catch(
              () => undefined,
            )
          }
        >
          Confirm release
        </button>
        <button disabled={busy} onClick={onCancel}>
          Cancel release
        </button>
      </div>
    );
  },
}));
vi.mock("~/app/_components/qualified-tutor-select", () => ({
  // Preserve caller-owned companions so these page tests exercise their placement.
  QualifiedTutorSelect: ({
    label,
    leading,
    actions,
    value,
    onChange,
    disabled,
    invalid,
    errorId,
  }: {
    label: string;
    leading?: ReactNode;
    actions?: ReactNode;
    value: string;
    onChange: (value: string) => void;
    disabled?: boolean;
    invalid?: boolean;
    errorId?: string;
  }) => (
    <div>
      {leading}
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={errorId}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">Choose</option>
        <option value="chosen-tutor">Chosen Tutor</option>
        <option value="other-tutor">Other Tutor</option>
      </select>
      {actions}
    </div>
  ),
}));
vi.mock("~/app/_components/assignment-workload", () => ({
  // Exercise the feature-owned write lifecycle; native modality, qualification
  // preparation and automatic admission are covered by their component suites.
  WorkloadAssignmentConfirmation: ({
    payload,
    busy,
    error,
    onConfirm,
    onCancel,
  }: {
    payload: unknown;
    busy: boolean;
    error?: string;
    onConfirm: (overrideTicket?: string) => unknown;
    onCancel: () => void;
  }) => {
    mocks.assignmentConfirm = onConfirm;
    mocks.assignmentCancel = onCancel;
    return (
      <div
        role="dialog"
        aria-label="Assignment consequences"
        aria-busy={busy}
        data-payload={JSON.stringify(payload)}
      >
        {error && <p role="alert">{error}</p>}
        <button
          disabled={busy}
          onClick={() =>
            void Promise.resolve(onConfirm("qualification-ticket")).catch(
              () => undefined,
            )
          }
        >
          Confirm assignment
        </button>
        <button disabled={busy} onClick={onCancel}>
          Cancel assignment
        </button>
      </div>
    );
  },
}));
vi.mock("~/trpc/react", () => ({
  api: {
    notification: {
      requestEmailStatus: {
        useQuery: () => ({
          data: null,
          isSuccess: true,
          isFetching: false,
          refetch: async () => ({ data: null, error: null }),
        }),
      },
      retryRequestEmail: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      declineRequestAppeal: { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
    useUtils: () => ({
      studentWorkflow: {
        adminRequests: {
          invalidate: mocks.invalidateRequests,
          fetch: mocks.fetchRequests,
        },
      },
      admin: {
        pairings: { invalidate: mocks.invalidatePairings },
        tutees: {
          invalidate: mocks.invalidateTutees,
          fetch: mocks.fetchTutees,
        },
      },
    }),
    account: {
      me: { useQuery: () => ({ data: { id: "staff-1", role: mocks.role } }) },
    },
    studentWorkflow: {
      headUnassign: { useMutation: () => ({ mutateAsync: mocks.unassign }) },
      resolveReview: {
        useMutation: () => ({ mutateAsync: vi.fn(), reset: vi.fn() }),
      },
      resolveSignupAppeal: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      adminRequests: {
        useQuery: () => ({
          data: mocks.survey
            ? [
                {
                  id: "survey-1",
                  name: mocks.unnamed ? "" : "Public survey student",
                  username: mocks.username,
                  email: "student@example.test",
                  contact: "Email",
                  state: mocks.state,
                  currentVersion: mocks.currentVersion,
                  confirmedAt: mocks.verified ? new Date("2026-10-01") : null,
                  submittedAt: new Date("2026-10-01"),
                  editedAt: mocks.edited ? new Date("2026-10-20") : null,
                  verificationDueAt: null,
                  subjects: [
                    { id: "math", name: "Mathematics" },
                    ...mocks.extraSubjects,
                  ],
                  slots: [],
                  reviews: mocks.reviewState
                    ? [
                        {
                          id: "review",
                          kind: "STUDENT_ABORT",
                          state: mocks.reviewState,
                          reason: "Synthetic withdrawal",
                          createdAt: new Date("2026-10-01"),
                        },
                      ]
                    : [],
                  appeal: mocks.appealState
                    ? {
                        id: "appeal",
                        state: mocks.appealState,
                        reason: "Synthetic correction",
                      }
                    : null,
                  pairings:
                    mocks.pairings ??
                    (mocks.assigned
                      ? [
                          {
                            id: "existing-math-pairing",
                            subject: "Mathematics",
                            tutor: { englishName: "Existing Tutor" },
                          },
                        ]
                      : []),
                  isInvalid: mocks.invalid,
                  invalidReason: mocks.invalid ? "Private staff reason" : null,
                  invalidatedAt: mocks.invalid ? new Date("2026-10-10") : null,
                  invalidatedByName: mocks.invalid ? "Staff Reviewer" : null,
                  invalidityVersion: mocks.invalid ? 1 : 0,
                },
              ]
            : [],
        }),
      },
      legacyReviews: {
        useQuery: () => ({
          data: [],
          error: mocks.legacyReviewsDenied
            ? { data: { code: "FORBIDDEN" }, message: "Review access denied" }
            : null,
          isSuccess: !mocks.legacyReviewsDenied,
        }),
      },
      resend: { useMutation: () => ({ mutate: vi.fn() }) },
      assign: {
        useMutation: () => {
          const [error, setError] = useState<Error | null>(null);
          const [pending, setPending] = useState(false);
          return {
            error: mocks.assignError ?? error,
            isPending: pending,
            reset: () => {
              mocks.assignReset();
              mocks.assignError = null;
              setError(null);
            },
            mutateAsync: async (input: unknown): Promise<unknown> => {
              setPending(true);
              setError(null);
              try {
                const result: unknown = await mocks.assign(input);
                setPending(false);
                return result;
              } catch (failure) {
                const err =
                  failure instanceof Error
                    ? failure
                    : new Error(String(failure));
                setError(err);
                setPending(false);
                throw failure;
              }
            },
          };
        },
      },
      setRequestInvalidity: {
        useMutation: () => ({ mutateAsync: mocks.changeSurvey }),
      },
    },
    admin: {
      sendAccountVerification: {
        useMutation: () => ({ mutate: vi.fn(), isPending: false }),
      },
      requestAccountSummary: {
        useQuery: () => ({ data: undefined, isLoading: false, error: null }),
      },
      declineSignup: {
        useMutation: () => {
          mocks.constructDecline();
          return { mutateAsync: mocks.decline };
        },
      },
      tutors: {
        useQuery: () => ({
          data: [
            {
              id: "chosen-tutor",
              englishName: "Chosen Tutor",
              status: "ACTIVE",
            },
            {
              id: "other-tutor",
              englishName: "Other Tutor",
              status: "ACTIVE",
            },
          ],
        }),
      },
      currentPeriod: {
        useQuery: () => ({
          data: mocks.periodLoading ? undefined : { termId: "term-1" },
          isLoading: mocks.periodLoading,
        }),
      },
      pairings: {
        useQuery: () => ({
          data: mocks.assigned
            ? [
                {
                  id: "legacy-pairing",
                  subject: "Mathematics",
                  tutorId: "existing-tutor",
                  tutor: { englishName: "Existing Tutor" },
                  tutees: [{ tutee: { id: "legacy-1" } }],
                },
              ]
            : [],
        }),
      },
      tutees: {
        useQuery: () => ({
          data: [
            {
              id: "legacy-1",
              status: "PENDING",
              intakeTermId: "term-1",
              englishName: mocks.unnamed ? "" : "Legacy public student",
              user:
                mocks.username || mocks.legacyUser
                  ? { username: mocks.username, ...mocks.legacyUser }
                  : null,
              owner: mocks.legacyOwner,
              signupSource: mocks.source,
              hasPendingInvalidityAppeal: mocks.legacyAppeal,
              signupSubmittedAt: new Date("2026-10-01"),
              createdAt: new Date("2026-10-01"),
              updatedAt: new Date("2026-10-01"),
              isInvalid: mocks.invalid,
              invalidReason: mocks.invalid ? "Private staff reason" : null,
              invalidatedAt: mocks.invalid ? new Date("2026-10-10") : null,
              invalidatedByName: mocks.invalid ? "Staff Reviewer" : null,
              invalidityVersion: mocks.invalid ? 1 : 0,
              gradeLevel: null,
              email: mocks.legacyEmail,
              phone: null,
              preferredContact: null,
              signedRulebook: false,
              // The real roster read has no `unverified` flag; its absence is not proof.
              signatureName: null,
              firstChoice: { id: "math", name: "Mathematics" },
              secondChoice: mocks.legacySecondChoice,
              availabilities: [],
              bannedMatch: null,
            },
          ],
        }),
      },
      assignSignup: {
        useMutation: (opts?: {
          onSuccess?: (data: { fulfilled?: boolean }) => unknown;
          onError?: (error: unknown) => unknown;
        }) => {
          const [error, setError] = useState<unknown>(null);
          const [pending, setPending] = useState(false);
          return {
            error: error as Error | null,
            isPending: pending,
            reset: () => {
              mocks.assignSignupReset();
              setError(null);
            },
            mutate: vi.fn(),
            mutateAsync: async (input: unknown) => {
              setPending(true);
              setError(null);
              try {
                const result = (await mocks.assignSignup(input)) as {
                  fulfilled?: boolean;
                };
                setPending(false);
                await opts?.onSuccess?.(result);
                return result;
              } catch (failure) {
                setError(failure);
                setPending(false);
                await opts?.onError?.(failure);
                throw failure;
              }
            },
          };
        },
      },
      deleteTutee: { useMutation: () => ({ mutate: vi.fn() }) },
      setSignupInvalidity: {
        useMutation: () => ({ mutateAsync: mocks.changeSignup }),
      },
    },
  },
}));
const content = (
  legacy = false,
  viewer = false,
  locale: "en" | "zh" = "en",
) => (
  <NextIntlClientProvider
    locale={locale}
    messages={locale === "zh" ? zh : en}
    timeZone="Asia/Shanghai"
  >
    <ReadOnlyProvider value={viewer}>
      {legacy ? <RequestsPage /> : <StudentRequestBoard />}
    </ReadOnlyProvider>
  </NextIntlClientProvider>
);
const show = (legacy = false, viewer = false) => {
  const view = render(content(legacy, viewer));
  if (mocks.invalid) {
    if (!viewer) fireEvent.click(screen.getByRole("tab", { name: /Closed/ }));
    fireEvent.click(
      screen.getByRole("button", { name: en.workflow.requestFilter.invalid }),
    );
  } else if (!mocks.verified) {
    fireEvent.click(
      screen.getByRole("button", {
        name: en.workflow.requestFilter.unverified,
      }),
    );
  }
  return view;
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.survey = true;
  mocks.invalid = true;
  mocks.source = "SELF_SERVICE";
  mocks.assigned = false;
  mocks.verified = true;
  mocks.edited = false;
  mocks.legacyEmail = null;
  mocks.legacyUser = null;
  mocks.legacyOwner = null;
  mocks.unnamed = false;
  mocks.username = null;
  mocks.periodLoading = false;
  mocks.role = "HEAD";
  mocks.legacyReviewsDenied = false;
  mocks.decline.mockResolvedValue({ ok: true });
  mocks.state = "OPEN";
  mocks.appealState = null;
  mocks.legacyAppeal = false;
  mocks.reviewState = null;
  mocks.currentVersion = 2;
  mocks.extraSubjects = [];
  mocks.pairings = null;
  mocks.assignError = null;
  mocks.assignReset.mockReset();
  mocks.assignSignupReset.mockReset();
  mocks.legacySecondChoice = null;
  mocks.assignmentConfirm = null;
  mocks.assignmentCancel = null;
  mocks.timedConfirm = null;
  mocks.timedCancel = null;
  mocks.assign.mockResolvedValue({ ok: true, emailSent: true });
  mocks.assignSignup.mockResolvedValue({ ok: true, fulfilled: false });
  mocks.invalidateRequests.mockResolvedValue(undefined);
  mocks.invalidateTutees.mockResolvedValue(undefined);
  mocks.invalidatePairings.mockResolvedValue(undefined);
  mocks.unassign.mockResolvedValue({ ok: true, version: 3 });
  mocks.changeSurvey.mockResolvedValue({ ok: true });
  mocks.changeSignup.mockResolvedValue({ ok: true });
  const fresh = (id: string) => [
    {
      id,
      isInvalid: mocks.invalid,
      invalidReason: mocks.invalid ? "Private staff reason" : null,
      invalidatedAt: mocks.invalid ? new Date("2026-10-10") : null,
      invalidatedByName: mocks.invalid ? "Staff Reviewer" : null,
      invalidityVersion: 2,
    },
  ];
  mocks.fetchRequests.mockImplementation(async () => fresh("survey-1"));
  mocks.fetchTutees.mockImplementation(async () => fresh("legacy-1"));
});
afterEach(cleanup);

it("never constructs a decline mutation in the observer page", () => {
  mocks.survey = false;
  mocks.invalid = false;
  render(content(true, true));
  expect(mocks.constructDecline).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("button", { name: en.admin.requests.decline }),
  ).toBeNull();
});

function openActionsMenu(
  scope: HTMLElement | null = null,
  locale: "en" | "zh" = "en",
) {
  const messages = locale === "zh" ? zh : en;
  const trigger = scope
    ? within(scope).getByRole("button", {
        name: new RegExp(`^${messages.admin.requests.actions}`),
      })
    : screen.getByRole("button", {
        name: new RegExp(`^${messages.admin.requests.actions}`),
      });
  fireEvent.click(trigger);
  return screen.getByRole("menu");
}

it("conceals an open decline review when only the legacy-review prerequisite denies access", async () => {
  mocks.survey = false;
  mocks.invalid = false;
  mocks.source = "STAFF";
  const view = render(content(true));
  const menu = openActionsMenu();
  fireEvent.click(
    within(menu).getByRole("menuitem", { name: en.admin.requests.decline }),
  );
  expect(await screen.findByRole("dialog")).toBeTruthy();
  mocks.legacyReviewsDenied = true;
  view.rerender(content(true));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("Review access denied")).toBeTruthy();
  expect(mocks.decline).not.toHaveBeenCalled();
});

it.each([
  { locale: "en" as const, label: "Edited", viewer: false },
  { locale: "zh" as const, label: "已修改", viewer: false },
  { locale: "en" as const, label: "Edited", viewer: true },
  { locale: "zh" as const, label: "已修改", viewer: true },
])(
  "keeps the edited badge neutral and unbracketed for $locale viewer=$viewer",
  ({ locale, label, viewer }) => {
    mocks.invalid = false;
    const view = render(content(false, viewer, locale));
    expect(screen.queryByText(label)).toBeNull();

    mocks.edited = true;
    view.rerender(content(false, viewer, locale));
    expect(screen.getByText(label).classList.contains("badge-slate")).toBe(
      true,
    );
    expect(screen.queryByText(`[${label}]`)).toBeNull();

    mocks.edited = false;
    view.rerender(content(false, viewer, locale));
    expect(screen.queryByText(label)).toBeNull();
  },
);

it.each([false, true])(
  "renders current unnamed requests with a handle or localized fallback (legacy=%s), preserving original labels when supplied",
  (legacy) => {
    mocks.survey = !legacy;
    mocks.invalid = false;
    mocks.unnamed = true;
    mocks.username = "learner-handle";
    const page = render(content(legacy));
    expect(screen.getByText("learner-handle")).toBeTruthy();
    mocks.username = null;
    page.rerender(content(legacy));
    expect(screen.getByText(en.participantNames.unnamed)).toBeTruthy();
    page.rerender(content(legacy, false, "zh"));
    expect(screen.getByText(zh.participantNames.unnamed)).toBeTruthy();
    mocks.unnamed = false;
    page.rerender(content(legacy));
    expect(
      screen.getByText(
        legacy ? /Legacy public student/ : "Public survey student",
      ),
    ).toBeTruthy();
    expect(mocks.changeSurvey).not.toHaveBeenCalled();
    expect(mocks.changeSignup).not.toHaveBeenCalled();
  },
);

it.each(
  [false, true].flatMap((verified) =>
    [false, true].flatMap((viewer) =>
      (["en", "zh"] as const).map((locale) => ({
        verified,
        viewer,
        locale,
      })),
    ),
  ),
)(
  "shows final request completion independently of mailbox proof for confirmed=$verified viewer=$viewer locale=$locale",
  ({ verified, viewer, locale }) => {
    mocks.invalid = false;
    mocks.verified = verified;
    const messages = locale === "zh" ? zh : en;
    const view = render(content(false, viewer, locale));
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.workflow.requestFilter.all,
      }),
    );
    const badge = screen.getByText(
      messages.survey[verified ? "requestConfirmed" : "requestIncomplete"],
    );
    expect(
      badge.classList.contains(verified ? "badge-green" : "badge-amber"),
    ).toBe(true);
    expect(badge.parentElement?.textContent).toContain("Public survey student");
    expect(
      screen.queryByText(
        messages.survey[verified ? "requestIncomplete" : "requestConfirmed"],
      ),
    ).toBeNull();

    // Final account review replaces the badge; intermediate mailbox proof cannot.
    mocks.verified = !verified;
    view.rerender(content(false, viewer, locale));
    expect(
      screen.queryByText(
        messages.survey[verified ? "requestConfirmed" : "requestIncomplete"],
      ),
    ).toBeNull();
    expect(
      screen.getByText(
        messages.survey[verified ? "requestIncomplete" : "requestConfirmed"],
      ),
    ).toBeTruthy();
  },
);

it.each(
  (["en", "zh"] as const).flatMap((locale) =>
    (
      [
        "unknown",
        "verified",
        "unverified",
        "different-address",
        "missing-metadata",
      ] as const
    ).map((evidence) => ({ locale, evidence })),
  ),
)(
  "uses actual legacy email evidence in $locale ($evidence)",
  ({ locale, evidence }) => {
    mocks.survey = false;
    mocks.invalid = false;
    mocks.legacyEmail = "learner@example.test";
    if (evidence !== "unknown") {
      mocks.legacyUser = {
        email:
          evidence === "different-address"
            ? "other@example.test"
            : "learner@example.test",
        ...(evidence === "missing-metadata"
          ? {}
          : {
              emailVerifiedAt:
                evidence === "unverified" ? null : new Date("2026-10-01"),
            }),
      };
    }
    const messages = locale === "zh" ? zh : en;
    const status =
      evidence === "verified"
        ? messages.admin.requests.emailVerifiedShort
        : evidence === "unverified"
          ? messages.admin.requests.emailUnverifiedShort
          : messages.admin.requests.emailUnknownShort;
    render(content(true, false, locale));
    if (evidence === "unverified") {
      expect(screen.queryByText(/Legacy public student/)).toBeNull();
      fireEvent.click(
        screen.getByRole("button", {
          name: messages.workflow.requestFilter.unverified,
        }),
      );
    }
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.admin.requests.details,
      }),
    );
    expect(
      screen.getByText(
        messages.workflow.emailStatus.replace("{status}", status),
      ),
    ).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: messages.tablePatterns.close,
      }),
    );
    // Contact uncertainty must not alter the existing manual-intake assignment rules.
    expect(screen.getAllByRole("combobox").length).toBeGreaterThan(0);
    expect(screen.queryByText(messages.workflow.verified)).toBeNull();
  },
);

it("uses retained ownership only without a current user and refreshes contact evidence", () => {
  mocks.survey = false;
  mocks.invalid = false;
  mocks.legacyEmail = "learner@example.test";
  mocks.legacyOwner = {
    email: "LEARNER@example.test",
    emailVerifiedAt: new Date("2026-10-01"),
  };
  const view = render(content(true));
  fireEvent.click(
    screen.getByRole("button", {
      name: en.admin.requests.details,
    }),
  );
  expect(screen.getByText("Email: Verified")).toBeTruthy();
  mocks.legacyUser = {
    email: "different@example.test",
    emailVerifiedAt: new Date("2026-10-01"),
  };
  view.rerender(content(true));
  expect(screen.getByText("Email: Verification not recorded")).toBeTruthy();
  expect(screen.queryByText("Email: Verified")).toBeNull();
  mocks.legacyUser = { email: "learner@example.test", emailVerifiedAt: null };
  view.rerender(content(true));
  expect(screen.queryByText("Email: Unverified")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: en.workflow.requestFilter.all }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: en.admin.requests.details,
    }),
  );
  expect(screen.getByText("Email: Unverified")).toBeTruthy();
  mocks.legacyUser.emailVerifiedAt = new Date("2026-10-02");
  view.rerender(content(true));
  expect(screen.getByText("Email: Verified")).toBeTruthy();
});

it.each([null, "", "   "])(
  "does not label a missing legacy email as verified (%s)",
  (email) => {
    mocks.survey = false;
    mocks.invalid = false;
    mocks.legacyEmail = email;
    mocks.legacyUser = {
      email: "learner@example.test",
      emailVerifiedAt: new Date("2026-10-01"),
    };
    render(content(true));
    fireEvent.click(
      screen.getByRole("button", {
        name: en.admin.requests.details,
      }),
    );
    expect(screen.queryByText(/^Email:/)).toBeNull();
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: en.tablePatterns.close,
      }),
    );
    expect(screen.getAllByRole("combobox").length).toBeGreaterThan(0);
  },
);

it("does not compare masked owner/contact addresses for read-only observers", () => {
  mocks.survey = false;
  mocks.invalid = false;
  mocks.legacyEmail = "Private";
  mocks.legacyUser = {
    email: "Private",
    emailVerifiedAt: new Date("2026-10-01"),
  };
  render(content(true, true));
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.requests.details }),
  );
  expect(screen.queryByText(/^Email:/)).toBeNull();
  expect(screen.queryByText("Private")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(
    screen.queryByRole("button", {
      name: new RegExp(`^${en.admin.requests.actions}`),
    }),
  ).toBeNull();
});

it.each([true, false])(
  "preserves independent invalid and closed request badges (verified=%s)",
  (verified) => {
    mocks.verified = verified;
    mocks.state = "INVALID_REJECTED";
    show();
    fireEvent.click(screen.getByRole("tab", { name: /Closed/ }));
    expect(
      screen.getByText(
        en.survey[verified ? "requestConfirmed" : "requestIncomplete"],
      ),
    ).toBeTruthy();
    expect(screen.getByText("Invalid entry")).toBeTruthy();
    expect(screen.getByText(en.signupAppeal.rejectedTitle)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: en.workflow.resend }),
    ).toBeNull();
  },
);

it("keeps a flagged public request visible in Closed without assignment controls or inline private reason", () => {
  show();
  expect(screen.getByText("Public survey student")).toBeTruthy();
  expect(screen.getByText("Invalid entry")).toBeTruthy();
  const menu = openActionsMenu();
  expect(
    within(menu).getByRole("menuitem", { name: "Review invalid flag" }),
  ).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByText("Private staff reason")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: en.workflow.requestFilter.open }),
  );
  expect(screen.queryByText("Public survey student")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: en.workflow.requestFilter.invalid }),
  );
  expect(screen.getByText("Public survey student")).toBeTruthy();
});

it("retains prior assignment evidence for an invalid request", () => {
  mocks.assigned = true;
  show();
  expect(screen.getByRole("tab", { name: /Assigned.*0/ })).toBeTruthy();
  expect(
    screen
      .getByRole("tab", { name: /Closed.*1/ })
      .getAttribute("aria-selected"),
  ).toBe("true");
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.requests.expand }),
  );
  expect(screen.getByText("Existing Tutor")).toBeTruthy();
  expect(screen.getByText("Invalid entry")).toBeTruthy();
});

it("allows matching an unflagged request and excludes it from the invalid filter", () => {
  mocks.invalid = false;
  show();
  expect(screen.getByRole("combobox")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: en.workflow.requestFilter.invalid }),
  );
  expect(screen.queryByText("Public survey student")).toBeNull();
});

it("includes legacy public signups in the invalid filter and blocks further assignment", () => {
  mocks.survey = false;
  show(true);
  fireEvent.click(
    screen.getByRole("button", { name: en.workflow.requestFilter.invalid }),
  );
  expect(screen.getByText(/Legacy public student/)).toBeTruthy();
  const menu = openActionsMenu();
  expect(
    within(menu).getByRole("menuitem", { name: "Review invalid flag" }),
  ).toBeTruthy();
  expect(
    within(menu).queryByRole("menuitem", { name: en.admin.requests.decline }),
  ).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("combobox")).toBeNull();
});

it("does not offer invalid flags for staff-created intake rows", () => {
  mocks.survey = false;
  mocks.invalid = false;
  mocks.source = "STAFF";
  show(true);
  const menu = openActionsMenu();
  expect(
    within(menu).queryByRole("menuitem", { name: "Flag invalid" }),
  ).toBeNull();
});

it("keeps the viewer's legacy summary free of private flag actions and reasons", () => {
  mocks.survey = false;
  show(true, true);
  expect(screen.getByText("Invalid entry")).toBeTruthy();
  expect(
    screen.queryByRole("button", {
      name: new RegExp(`^${en.admin.requests.actions}`),
    }),
  ).toBeNull();
  expect(screen.queryByText("Private staff reason")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
});

it.each([
  { legacy: false, change: "validity" },
  { legacy: false, change: "group" },
  { legacy: true, change: "validity" },
  { legacy: true, change: "group" },
])(
  "retains the $legacy legacy request draft when background $change moves its card",
  async ({ legacy, change }) => {
    mocks.survey = !legacy;
    mocks.invalid = false;
    const name = legacy ? "Legacy public student" : "Public survey student";
    const mutation = legacy ? mocks.changeSignup : mocks.changeSurvey;
    const view = show(legacy);
    fireEvent.click(
      screen.getByRole("button", { name: en.workflow.requestFilter.open }),
    );
    fireEvent.click(
      within(openActionsMenu()).getByRole("menuitem", { name: "Flag invalid" }),
    );
    fireEvent.change(within(screen.getByRole("dialog")).getByRole("textbox"), {
      target: { value: "My pending signup review" },
    });
    if (change === "validity") mocks.invalid = true;
    else mocks.assigned = true;
    view.rerender(content(legacy));
    expect(
      within(screen.getByRole("tabpanel")).queryByText(new RegExp(name)),
    ).toBeNull();
    const dialog = screen.getByRole("dialog", {
      name: `Flag ${name} as Invalid?`,
    });
    expect(within(dialog).getByRole<HTMLTextAreaElement>("textbox").value).toBe(
      "My pending signup review",
    );
    mutation.mockRejectedValueOnce(new Error("Signup changed"));
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Flag invalid" }),
    );
    await waitFor(() =>
      expect(screen.getByText("Signup changed")).toBeTruthy(),
    );
    expect(mutation).toHaveBeenCalledExactlyOnceWith({
      id: legacy ? "legacy-1" : "survey-1",
      invalid: true,
      reason: "My pending signup review",
      expectedInvalidityVersion: 0,
    });
    expect(within(dialog).getByRole<HTMLTextAreaElement>("textbox").value).toBe(
      "My pending signup review",
    );
  },
);

it.each([
  { legacy: false, clearing: false },
  { legacy: false, clearing: true },
  { legacy: true, clearing: false },
  { legacy: true, clearing: true },
])(
  "retains read-only refresh recovery outside a filtered signup card (legacy=$legacy, clearing=$clearing)",
  async ({ legacy, clearing }) => {
    mocks.survey = !legacy;
    mocks.invalid = clearing;
    const name = legacy ? "Legacy public student" : "Public survey student";
    const mutation = legacy ? mocks.changeSignup : mocks.changeSurvey;
    const primary = legacy ? mocks.invalidateTutees : mocks.invalidateRequests;
    const sibling = legacy ? mocks.invalidateRequests : mocks.invalidateTutees;
    const fetch = legacy ? mocks.fetchTutees : mocks.fetchRequests;
    const view = show(legacy);
    fireEvent.click(
      screen.getByRole("button", {
        name: clearing
          ? en.workflow.requestFilter.invalid
          : en.workflow.requestFilter.open,
      }),
    );
    fireEvent.click(
      within(openActionsMenu()).getByRole("menuitem", {
        name: clearing ? "Review invalid flag" : "Flag invalid",
      }),
    );
    fireEvent.change(within(screen.getByRole("dialog")).getByRole("textbox"), {
      target: { value: "Reviewed signup evidence" },
    });
    let rejectSibling!: (error: Error) => void;
    const held = new Promise<void>((_resolve, reject) => {
      rejectSibling = reject;
    });
    sibling.mockImplementationOnce(() => held);
    // The canonical fetch succeeds and drops this row before the other reader
    // fails. Recovery must survive both the card's removal and closing the dialog.
    fetch.mockImplementation(async () => {
      mocks.invalid = !clearing;
      view.rerender(content(legacy));
      return [
        {
          id: legacy ? "legacy-1" : "survey-1",
          isInvalid: mocks.invalid,
          invalidReason: mocks.invalid ? "Reviewed signup evidence" : null,
          invalidatedAt: mocks.invalid ? new Date("2026-10-12") : null,
          invalidatedByName: mocks.invalid ? "Admin" : null,
          invalidityVersion: clearing ? 2 : 1,
        },
      ];
    });
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: clearing ? "Clear invalid flag" : "Flag invalid",
      }),
    );
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(primary).not.toHaveBeenCalled();
    expect(
      within(screen.getByRole("tabpanel")).queryByText(new RegExp(name)),
    ).toBeNull();
    expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      rejectSibling(new Error("Related signup refresh failed"));
    });
    await waitFor(() =>
      expect(screen.getByText(en.requestInvalidity.refreshFailed)).toBeTruthy(),
    );
    expect(
      screen.queryByRole("button", {
        name: clearing ? "Clear invalid flag" : "Flag invalid",
      }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const recovery = screen.getByRole("region", { name });
    expect(
      within(recovery).getByText("Related signup refresh failed"),
    ).toBeTruthy();
    fireEvent.click(
      within(recovery).getByRole("button", { name: "Retry refresh" }),
    );
    await waitFor(() =>
      expect(screen.getByText(en.requestInvalidity.saved)).toBeTruthy(),
    );
    expect(screen.queryByText(en.requestInvalidity.refreshFailed)).toBeNull();
    expect(primary).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(mutation).toHaveBeenCalledExactlyOnceWith({
      id: legacy ? "legacy-1" : "survey-1",
      invalid: !clearing,
      reason: "Reviewed signup evidence",
      expectedInvalidityVersion: clearing ? 1 : 0,
    });
  },
);

it.each(["en", "zh"] as const)(
  "keeps the %s legacy disclosure explicit and independent from invalidity",
  (locale) => {
    render(content(true, true, locale));
    const messages = locale === "zh" ? zh : en;
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.workflow.requestFilter.invalid,
      }),
    );
    const control = screen.getByRole<HTMLButtonElement>("button", {
      name: messages.admin.requests.collapse,
    });
    control.focus();
    expect(control.type).toBe("button");
    expect(control.getAttribute("aria-expanded")).toBe("true");
    expect(control.className).toContain("control-compact");
    const ids = control.getAttribute("aria-controls")!.split(" ");
    expect(ids).toHaveLength(2);
    expect(ids.every((id) => !!document.getElementById(id))).toBe(true);
    fireEvent.click(control);
    expect(control.getAttribute("aria-expanded")).toBe("false");
    expect(control.getAttribute("aria-label")).toBe(
      messages.admin.requests.expand,
    );
    expect(document.activeElement).toBe(control);
    expect(screen.getByText("Legacy public student")).toBeTruthy();
    expect(screen.queryByText("Private staff reason")).toBeNull();
    fireEvent.click(control);
    expect(control.getAttribute("aria-expanded")).toBe("true");
    expect(control.getAttribute("aria-label")).toBe(
      messages.admin.requests.collapse,
    );
    expect(mocks.changeSignup).not.toHaveBeenCalled();
  },
);
it("starts fulfilled legacy requests collapsed and auto-collapses after fulfillment", () => {
  mocks.invalid = false;
  const view = render(content(true, true));
  const control = screen.getByRole("button", {
    name: en.admin.requests.collapse,
  });
  mocks.assigned = true;
  view.rerender(content(true, true));
  expect(control.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(control);
  expect(control.getAttribute("aria-expanded")).toBe("true");
  cleanup();
  render(content(true, true));
  expect(
    screen
      .getByRole("button", { name: en.admin.requests.expand })
      .getAttribute("aria-expanded"),
  ).toBe("false");
});

it.each(["en", "zh"] as const)(
  "numbers the visible %s staff and self-service requests in one queue",
  (locale) => {
    mocks.invalid = false;
    mocks.source = "STAFF";
    render(content(true, false, locale));
    // Equal submission times use the same stable source-id tie breaker as the
    // queue. Staff's former source-local #1 must not duplicate survey's #1.
    const staff = document.getElementById("request-signup-legacy-1")!;
    const survey = document.getElementById("request-survey-survey-1")!;
    expect(within(staff).getByText("#1")).toBeTruthy();
    expect(within(survey).getByText("#2")).toBeTruthy();
    expect(
      screen.getAllByText(/^#\d+$/).map((label) => label.textContent),
    ).toEqual(["#1", "#2"]);
  },
);

it("renumbers the filtered mixed queue after sorting by original submission priority", () => {
  mocks.invalid = false;
  const entries = (flagEarly: boolean) => [
    {
      id: "later-staff",
      group: "matching" as const,
      submittedAt: new Date("2026-10-02"),
      content: (order: number) => (
        <article>#{order} Later staff request</article>
      ),
    },
    {
      id: "earlier-staff",
      group: "matching" as const,
      invalid: flagEarly,
      submittedAt: new Date("2026-09-30"),
      content: (order: number) => (
        <article>#{order} Earlier staff request</article>
      ),
    },
  ];
  const page = (flagEarly: boolean) => (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <StudentRequestBoard additionalEntries={entries(flagEarly)} />
    </NextIntlClientProvider>
  );
  const view = render(page(false));
  expect(screen.getByText("#1 Earlier staff request")).toBeTruthy();
  expect(
    within(document.getElementById("request-survey-survey-1")!).getByText("#2"),
  ).toBeTruthy();
  expect(screen.getByText("#3 Later staff request")).toBeTruthy();
  view.rerender(page(true));
  expect(screen.queryByText(/Earlier staff request/)).toBeNull();
  expect(
    within(document.getElementById("request-survey-survey-1")!).getByText("#1"),
  ).toBeTruthy();
  expect(screen.getByText("#2 Later staff request")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: en.workflow.requestFilter.all }),
  );
  fireEvent.click(screen.getByRole("tab", { name: /^Closed 1$/ }));
  expect(screen.getByText("#1 Earlier staff request")).toBeTruthy();
});

it.each(["en", "zh"] as const)(
  "keeps the %s self-service disclosure accessible with its summary and actions available",
  (locale) => {
    mocks.invalid = false;
    mocks.verified = false;
    const view = render(content(false, false, locale));
    const messages = locale === "zh" ? zh : en;
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.workflow.requestFilter.unverified,
      }),
    );
    const control = screen.getByRole<HTMLButtonElement>("button", {
      name: messages.admin.requests.collapse,
    });
    control.focus();
    expect(control.type).toBe("button");
    expect(control.getAttribute("aria-expanded")).toBe("true");
    expect(control.className).toContain("control-compact");
    const ids = control.getAttribute("aria-controls")!.split(" ");
    expect(ids.every((id) => !!document.getElementById(id))).toBe(true);
    expect(ids.length).toBeGreaterThan(0);
    fireEvent.click(control);
    expect(control.getAttribute("aria-expanded")).toBe("false");
    expect(control.getAttribute("aria-label")).toBe(
      messages.admin.requests.expand,
    );
    expect(document.activeElement).toBe(control);
    expect(
      screen.getByRole("heading", { name: "Public survey student" }),
    ).toBeTruthy();
    expect(screen.getByText("#1")).toBeTruthy();
    expect(screen.getByText(messages.survey.requestIncomplete)).toBeTruthy();
    const menu = openActionsMenu(null, locale);
    expect(
      within(menu).getByRole("menuitem", {
        name: messages.admin.requests.resendSetupLink,
      }),
    ).toBeTruthy();
    expect(
      within(menu).getByRole("menuitem", { name: messages.signupEditing.edit }),
    ).toBeTruthy();
    expect(
      within(menu).getByRole("menuitem", {
        name: messages.requestInvalidity.flag,
      }),
    ).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("combobox")).toBeNull();
    view.rerender(content(false, false, locale));
    expect(control.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(control);
    expect(control.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("combobox")).toBeTruthy();
    expect(mocks.assign).not.toHaveBeenCalled();
    expect(mocks.changeSurvey).not.toHaveBeenCalled();
  },
);

it("auto-collapses newly fulfilled self-service details once while preserving a deliberate reopening", () => {
  // Keep the invalid row in Closed while assignment evidence arrives, so this
  // checks the mounted card's transition rather than a tab switch's remount.
  const view = show();
  const control = screen.getByRole("button", {
    name: en.admin.requests.collapse,
  });
  mocks.assigned = true;
  view.rerender(content());
  expect(control.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("group", { name: "Mathematics" })).toBeNull();
  fireEvent.click(control);
  expect(screen.getByRole("group", { name: "Mathematics" })).toBeTruthy();
  view.rerender(content());
  expect(control.getAttribute("aria-expanded")).toBe("true");
  mocks.assigned = false;
  view.rerender(content());
  expect(control.getAttribute("aria-expanded")).toBe("true");
  mocks.assigned = true;
  view.rerender(content());
  expect(control.getAttribute("aria-expanded")).toBe("false");
});

it("starts fully assigned self-service requests collapsed with summary status available", () => {
  mocks.invalid = false;
  mocks.assigned = true;
  render(content());
  fireEvent.click(screen.getByRole("tab", { name: /^Assigned 1$/ }));
  const control = screen.getByRole("button", {
    name: en.admin.requests.expand,
  });
  expect(control.getAttribute("aria-expanded")).toBe("false");
  expect(
    screen.getByRole("heading", { name: "Public survey student" }),
  ).toBeTruthy();
  expect(screen.getByText(en.admin.requests.fulfilled)).toBeTruthy();
  expect(screen.queryByRole("group", { name: "Mathematics" })).toBeNull();
  fireEvent.click(control);
  expect(screen.getByRole("group", { name: "Mathematics" })).toBeTruthy();
});

it("lets an observer choose the static invalidity filter while its period read loads", () => {
  mocks.periodLoading = true;
  render(content(true, true));
  const invalid = screen.getByRole("button", {
    name: en.workflow.requestFilter.invalid,
  });
  fireEvent.click(invalid);
  expect(invalid.getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByText("Legacy public student")).toBeNull();
  expect(mocks.changeSignup).not.toHaveBeenCalled();
});

it.each(["en", "zh"] as const)(
  "keeps the %s verification and edit actions in one ordered request header",
  (locale) => {
    mocks.invalid = false;
    mocks.verified = false;
    render(content(false, false, locale));
    const messages = locale === "zh" ? zh : en;
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.workflow.requestFilter.unverified,
      }),
    );
    const card = screen
      .getByRole("heading", { name: "Public survey student" })
      .closest("article")!;
    const header = card.querySelector("header")!;
    expect(
      within(header)
        .getAllByRole("button")
        .filter((button) => !button.hasAttribute("aria-controls"))
        .map((button) => button.textContent),
    ).toEqual([
      messages.admin.requests.details,
      messages.admin.requests.actions,
    ]);
    const menu = openActionsMenu(header, locale);
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      messages.admin.requests.viewAccount,
      messages.admin.requests.resendSetupLink,
      messages.signupEditing.edit,
      messages.requestInvalidity.flag,
    ]);
    expect(within(header).queryByRole("combobox")).toBeNull();
  },
);

it.each(["HEAD", "ADMIN", "COORDINATOR"])(
  "keeps every assignment with its subject and tutor, including duplicate and removed choices (%s)",
  (role) => {
    mocks.invalid = false;
    mocks.role = role;
    mocks.extraSubjects = [{ id: "physics", name: "Physics" }];
    mocks.pairings = [
      {
        id: "math-a",
        subject: "Mathematics",
        tutor: { englishName: "First Tutor" },
      },
      {
        id: "math-b",
        subject: "Mathematics",
        tutor: { englishName: "", user: { username: "second.tutor" } },
      },
      {
        id: "history-c",
        subject: "History",
        tutor: { englishName: "History Tutor" },
      },
    ];
    render(content());
    const action =
      role === "HEAD" || role === "ADMIN"
        ? en.signupAppeal.unassign
        : en.signupAppeal.proposeUnassign;
    const mathRows = screen.getAllByRole("group", {
      name: "Mathematics",
    });
    expect(mathRows).toHaveLength(2);
    for (const [index, tutor] of ["First Tutor", "second.tutor"].entries()) {
      expect(within(mathRows[index]!).getByText(tutor)).toBeTruthy();
      expect(
        within(mathRows[index]!).getAllByRole("button", {
          name: action,
        }),
      ).toHaveLength(1);
      expect(
        within(mathRows[index]!).queryByRole("button", {
          name:
            role === "COORDINATOR"
              ? en.signupAppeal.unassign
              : en.signupAppeal.proposeUnassign,
        }),
      ).toBeNull();
      expect(mathRows[index]!.children[0]?.textContent).toBe("Mathematics");
    }
    const historicalChoice = screen.getByRole("group", {
      name: "History",
    });
    expect(within(historicalChoice).getByText("History Tutor")).toBeTruthy();
    expect(
      within(historicalChoice).getByRole("button", {
        name: action,
      }),
    ).toBeTruthy();
    expect(historicalChoice.children[0]?.textContent).toBe("History");
    const pendingChoice = screen.getByRole("group", {
      name: "Physics",
    });
    const pendingSelect = within(pendingChoice).getByRole("combobox");
    expect(pendingSelect).toBeTruthy();
    const assignBtn = within(pendingChoice).getByRole<HTMLButtonElement>(
      "button",
      {
        name: en.workflow.assign,
      },
    );
    expect(assignBtn.disabled).toBe(false);
    fireEvent.click(assignBtn);
    expect(pendingSelect.getAttribute("aria-invalid")).toBe("true");
    expect(
      within(pendingChoice).getByText(en.formValidation.selectOption),
    ).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.assign).not.toHaveBeenCalled();
    const header = screen
      .getByRole("heading", { name: "Public survey student" })
      .closest("article")!
      .querySelector("header")!;
    expect(
      within(header).queryByRole("button", { name: new RegExp(action) }),
    ).toBeNull();
  },
);

it("keeps assignment evidence readable for observers without exposing edit or release controls", () => {
  mocks.invalid = false;
  mocks.role = "VIEWER";
  mocks.pairings = [
    {
      id: "math",
      subject: "Mathematics",
      tutor: { englishName: "Visible Tutor" },
    },
  ];
  render(content(false, true));
  fireEvent.click(screen.getByRole("tab", { name: /Assigned.*1/ }));
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.requests.expand }),
  );
  const row = screen.getByRole("group", { name: "Mathematics" });
  expect(within(row).getByText("Visible Tutor")).toBeTruthy();
  expect(within(row).queryByRole("button")).toBeNull();
  expect(
    screen.queryByRole("button", { name: en.signupEditing.edit }),
  ).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
});

it.each(["en", "zh"] as const)(
  "keeps short %s release buttons scoped to their tutor rows and full subjects in review titles",
  (locale) => {
    mocks.invalid = false;
    mocks.extraSubjects = [{ id: "physics", name: "Physics" }];
    mocks.pairings = [
      {
        id: "math-first",
        subject: "Mathematics",
        tutor: { englishName: "First Tutor" },
      },
      {
        id: "math-second",
        subject: "Mathematics",
        tutor: { englishName: "Second Tutor" },
      },
      {
        id: "history",
        subject: "History",
        tutor: { englishName: "History Tutor" },
      },
    ];
    render(content(false, false, locale));
    const messages = locale === "zh" ? zh : en;
    for (const pairing of mocks.pairings) {
      const row = screen
        .getAllByRole("group", { name: pairing.subject })
        .find((group) => within(group).queryByText(pairing.tutor.englishName))!;
      const release = within(row).getByRole("button", {
        name: messages.signupAppeal.unassign,
      });
      expect(release.textContent).toBe(messages.signupAppeal.unassign);
      fireEvent.click(release);
      const dialog = screen.getByRole("dialog", {
        name: `${messages.signupAppeal.unassign} · ${pairing.subject}`,
      });
      expect(dialog.getAttribute("data-target")).toBe(`survey-1:${pairing.id}`);
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Cancel release" }),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    expect(mocks.unassign).not.toHaveBeenCalled();
  },
);

it("keeps invalid unverified requests reviewable while disabling resend and matching", () => {
  mocks.verified = false;
  show();
  const card = screen
    .getByRole("heading", { name: "Public survey student" })
    .closest("article")!;
  const header = card.querySelector("header")!;
  const menu = openActionsMenu(header);
  expect(
    within(menu).getByRole("menuitem", { name: en.requestInvalidity.review }),
  ).toBeTruthy();
  expect(
    within(menu).getByRole<HTMLButtonElement>("menuitem", {
      name: en.admin.requests.resendSetupLink,
    }).disabled,
  ).toBe(true);
  expect(
    within(menu).getByRole("menuitem", { name: en.signupEditing.edit }),
  ).toBeTruthy();
  expect(within(card).queryByRole("combobox")).toBeNull();
});

it.each(["RECALLED", "DISQUALIFIED", "ABORTED", "INVALID_REJECTED"])(
  "keeps terminal %s requests out of matching and release flows while retaining staff editing",
  (state) => {
    mocks.invalid = false;
    mocks.verified = false;
    mocks.state = state;
    mocks.pairings = [
      {
        id: "retained",
        subject: "Mathematics",
        tutor: { englishName: "Prior Tutor" },
      },
    ];
    render(content());
    fireEvent.click(
      screen.getByRole("button", { name: en.workflow.requestFilter.all }),
    );
    fireEvent.click(screen.getByRole("tab", { name: /Closed.*1/ }));
    const card = screen
      .getByRole("heading", { name: "Public survey student" })
      .closest("article")!;
    const menu = openActionsMenu(card);
    expect(
      within(menu).getByRole("menuitem", { name: en.signupEditing.edit }),
    ).toBeTruthy();
    expect(
      within(menu).queryByRole("menuitem", {
        name: en.admin.requests.resendSetupLink,
      }),
    ).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      within(card).queryByRole("button", {
        name: /Release assignment|Propose releasing assignment/,
      }),
    ).toBeNull();
    expect(within(card).queryByRole("combobox")).toBeNull();
  },
);

it("preserves a release review and captured version while its pairing moves between chosen and unmatched subjects", async () => {
  mocks.invalid = false;
  // Two choices keep this request in the matching panel throughout regrouping,
  // isolating child identity from intentional board-tab disposal.
  mocks.extraSubjects = [{ id: "physics", name: "Physics" }];
  const pairing = {
    id: "stable-pairing",
    subject: "Mathematics",
    tutor: { englishName: "Retained Tutor" },
  };
  mocks.pairings = [pairing];
  const page = render(content());
  fireEvent.click(
    screen.getByRole("button", {
      name: en.signupAppeal.unassign,
    }),
  );
  const dialog = screen.getByRole("dialog");
  expect(
    screen.getByRole("dialog", {
      name: `${en.signupAppeal.unassign} · Mathematics`,
    }),
  ).toBe(dialog);
  expect(dialog.getAttribute("data-target")).toBe("survey-1:stable-pairing");

  mocks.currentVersion = 9;
  mocks.pairings = [{ ...pairing, subject: "History" }];
  page.rerender(content());
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(screen.getByRole("group", { name: "History" }).contains(dialog)).toBe(
    true,
  );
  expect(mocks.unassign).not.toHaveBeenCalled();

  let rejectWrite!: (failure: Error) => void;
  mocks.unassign.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectWrite = reject;
      }),
  );
  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "Staff release reason" },
  });
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Confirm release" }),
  );
  await waitFor(() => expect(mocks.unassign).toHaveBeenCalledOnce());
  mocks.pairings = [{ ...pairing, subject: "Physics" }];
  page.rerender(content());
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(dialog.getAttribute("aria-busy")).toBe("true");
  expect(
    within(dialog).getByRole<HTMLButtonElement>("button", {
      name: "Cancel release",
    }).disabled,
  ).toBe(true);
  await act(async () => rejectWrite(new Error("Assignment version changed")));
  expect(
    await within(dialog).findByText("Assignment version changed"),
  ).toBeTruthy();
  expect(dialog.getAttribute("data-target")).toBe("survey-1:stable-pairing");
  expect(mocks.unassign.mock.calls[0]?.[0]).toMatchObject({
    id: "survey-1",
    pairingId: "stable-pairing",
    expectedVersion: 2,
    signedTicket: "release-ticket",
  });

  // Retrying a rejected write preserves the original intent rather than silently
  // adopting the version that arrived during the review.
  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "Staff release reason" },
  });
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Confirm release" }),
  );
  await waitFor(() => expect(mocks.unassign).toHaveBeenCalledTimes(2));
  expect(mocks.unassign.mock.calls[1]?.[0]).toEqual(
    mocks.unassign.mock.calls[0]?.[0],
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("retains accepted-release refresh recovery across subject regrouping without repeating the write", async () => {
  mocks.invalid = false;
  mocks.extraSubjects = [{ id: "physics", name: "Physics" }];
  const pairing = {
    id: "stable-pairing",
    subject: "Mathematics",
    tutor: { englishName: "Retained Tutor" },
  };
  mocks.pairings = [pairing];
  mocks.invalidateRequests.mockRejectedValue(
    new Error("Offline after acceptance"),
  );
  const page = render(content());
  fireEvent.click(
    screen.getByRole("button", {
      name: en.signupAppeal.unassign,
    }),
  );
  fireEvent.change(within(screen.getByRole("dialog")).getByRole("textbox"), {
    target: { value: "Staff release reason" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm release" }));
  await screen.findByText(en.signupEditing.savedRefresh);
  mocks.pairings = [{ ...pairing, subject: "History" }];
  mocks.currentVersion = 9;
  page.rerender(content());
  const row = screen.getByRole("group", { name: "History" });
  expect(within(row).getByText(en.signupEditing.savedRefresh)).toBeTruthy();
  expect(
    within(row).getByRole<HTMLButtonElement>("button", {
      name: en.signupAppeal.unassign,
    }).disabled,
  ).toBe(true);
  mocks.invalidateRequests.mockResolvedValue(undefined);
  fireEvent.click(
    within(row).getByRole("button", { name: en.signupEditing.retryRefresh }),
  );
  await waitFor(() =>
    expect(screen.queryByText(en.signupEditing.savedRefresh)).toBeNull(),
  );
  expect(mocks.unassign).toHaveBeenCalledOnce();
});

const assignedMath = {
  id: "new-math-pairing",
  subject: "Mathematics",
  tutor: { englishName: "Chosen Tutor" },
};

function openSubjectAssignment(locale: "en" | "zh" = "en") {
  const messages = locale === "zh" ? zh : en;
  const row = screen.getByRole("group", { name: "Mathematics" });
  fireEvent.change(within(row).getByRole("combobox"), {
    target: { value: "chosen-tutor" },
  });
  fireEvent.click(
    within(row).getByRole("button", { name: messages.workflow.assign }),
  );
  return screen.getByRole("dialog");
}

function reviewSubjectAssignment(locale: "en" | "zh" = "en") {
  fireEvent.click(
    within(openSubjectAssignment(locale)).getByRole("button", {
      name: "Confirm release",
    }),
  );
  return screen.getByRole("dialog", { name: "Assignment consequences" });
}

it.each(["en", "zh"] as const)(
  "retains the %s selected tutor and accepted-write recovery through collapse",
  async (locale) => {
    mocks.invalid = false;
    mocks.extraSubjects = [{ id: "physics", name: "Physics" }];
    mocks.invalidateTutees.mockRejectedValue(
      new Error("Offline after acceptance"),
    );
    const page = render(content(false, false, locale));
    const messages = locale === "zh" ? zh : en;
    const math = screen.getByRole("group", { name: "Mathematics" });
    const select = within(math).getByRole<HTMLSelectElement>("combobox");
    fireEvent.change(select, { target: { value: "chosen-tutor" } });
    const control = screen.getByRole("button", {
      name: messages.admin.requests.collapse,
    });
    fireEvent.click(control);
    expect(screen.queryByRole("combobox")).toBeNull();
    page.rerender(content(false, false, locale));
    fireEvent.click(control);
    expect(within(math).getByRole("combobox")).toBe(select);
    expect(select.value).toBe("chosen-tutor");
    expect(mocks.assign).not.toHaveBeenCalled();
    fireEvent.click(
      within(math).getByRole("button", { name: messages.workflow.assign }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Confirm release" }));
    // Settle the accepted write, failed refresh and feedback's attention effect
    // before testing a deliberate collapse of that newly revealed feedback.
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Confirm assignment" }),
      );
    });
    await screen.findByText(messages.signupEditing.savedRefresh);
    expect(mocks.assign).toHaveBeenCalledExactlyOnceWith({
      id: "survey-1",
      subjectId: "math",
      tutorId: "chosen-tutor",
      ticket: "release-ticket",
      overrideTicket: "qualification-ticket",
    });
    const acceptedConfirm = mocks.assignmentConfirm!;
    expect(math.isConnected).toBe(true);
    expect(select.isConnected).toBe(true);
    expect(control.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(control);
    expect(control.getAttribute("aria-expanded")).toBe("false");
    expect(within(math).queryByRole("combobox")).toBeNull();
    expect(math.querySelector("select")).toBe(select);
    page.rerender(content(false, false, locale));
    expect(control.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.admin.requests.expand,
      }),
    );
    expect(control.getAttribute("aria-expanded")).toBe("true");
    expect(within(math).getByRole("combobox")).toBe(select);
    expect(select.value).toBe("chosen-tutor");
    expect(within(math).getByRole<HTMLSelectElement>("combobox").disabled).toBe(
      true,
    );
    expect(screen.getByText(messages.signupEditing.savedRefresh)).toBeTruthy();
    // A retained stale callback and read-only Retry must never repeat the write.
    await act(async () => {
      await acceptedConfirm("qualification-ticket");
    });
    mocks.invalidateTutees.mockResolvedValue(undefined);
    fireEvent.click(
      screen.getByRole("button", { name: messages.signupEditing.retryRefresh }),
    );
    await waitFor(() =>
      expect(
        screen.queryByText(messages.signupEditing.savedRefresh),
      ).toBeNull(),
    );
    expect(mocks.assign).toHaveBeenCalledOnce();
    expect(mocks.invalidateTutees).toHaveBeenCalledTimes(2);
  },
);

it.each(["en", "zh"] as const)(
  "retains the accessible %s failed-email outcome after the first of two subjects becomes assigned",
  async (locale) => {
    mocks.invalid = false;
    mocks.verified = false;
    mocks.extraSubjects = [{ id: "physics", name: "Physics" }];
    mocks.assign.mockResolvedValue({ ok: true, emailSent: false });
    const page = render(content(false, false, locale));
    const messages = locale === "zh" ? zh : en;
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.workflow.requestFilter.unverified,
      }),
    );
    mocks.invalidateRequests.mockImplementation(async () => {
      mocks.pairings = [assignedMath];
      page.rerender(content(false, false, locale));
    });
    fireEvent.click(
      within(reviewSubjectAssignment(locale)).getByRole("button", {
        name: "Confirm assignment",
      }),
    );
    const warning = await screen.findByText(messages.workflow.resendFailed);
    expect(warning.getAttribute("role")).toBe("status");
    expect(warning.closest("article")).toBe(
      screen
        .getByRole("heading", { name: "Public survey student" })
        .closest("article"),
    );
    expect(screen.getAllByRole("group", { name: "Mathematics" })).toHaveLength(
      1,
    );
    expect(
      within(screen.getByRole("group", { name: "Mathematics" })).queryByRole(
        "combobox",
      ),
    ).toBeNull();
    expect(
      within(screen.getByRole("group", { name: "Physics" })).getByRole(
        "combobox",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.assign).toHaveBeenCalledExactlyOnceWith({
      id: "survey-1",
      subjectId: "math",
      tutorId: "chosen-tutor",
      ticket: "release-ticket",
      overrideTicket: "qualification-ticket",
    });
  },
);

it("emits no duplicate subject row or empty layout wrapper for an idle paired controller", () => {
  mocks.invalid = false;
  mocks.extraSubjects = [{ id: "physics", name: "Physics" }];
  mocks.pairings = [assignedMath];
  render(content());
  const math = screen.getByRole("group", { name: "Mathematics" });
  const physics = screen.getByRole("group", { name: "Physics" });
  expect(math.parentElement).toBe(physics.parentElement);
  expect([...math.parentElement!.children]).toEqual([math, physics]);
  expect(screen.queryByText(en.workflow.resendFailed)).toBeNull();
});

it("retains read-only accepted-assignment recovery when pairing arrival succeeds but another refresh fails", async () => {
  mocks.invalid = false;
  mocks.extraSubjects = [{ id: "physics", name: "Physics" }];
  mocks.invalidateTutees.mockRejectedValue(
    new Error("Offline after acceptance"),
  );
  const page = render(content());
  mocks.invalidateRequests.mockImplementation(async () => {
    mocks.pairings = [assignedMath];
    page.rerender(content());
  });
  fireEvent.click(
    within(reviewSubjectAssignment()).getByRole("button", {
      name: "Confirm assignment",
    }),
  );
  await screen.findByText(en.signupEditing.savedRefresh);
  expect(screen.getByRole("group", { name: "Mathematics" })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  // Even a stale retained callback cannot resubmit an accepted proof.
  await act(async () => {
    await mocks.assignmentConfirm?.("qualification-ticket");
  });
  mocks.invalidateTutees.mockResolvedValue(undefined);
  fireEvent.click(
    screen.getByRole("button", { name: en.signupEditing.retryRefresh }),
  );
  await waitFor(() =>
    expect(screen.queryByText(en.signupEditing.savedRefresh)).toBeNull(),
  );
  expect(mocks.assign).toHaveBeenCalledOnce();
  expect(mocks.invalidateTutees).toHaveBeenCalledTimes(2);
});

it("preserves open and pending assignment reviews across external pairing refresh, guarding duplicate admission", async () => {
  mocks.invalid = false;
  mocks.extraSubjects = [{ id: "physics", name: "Physics" }];
  const page = render(content());
  const timed = openSubjectAssignment();
  mocks.currentVersion = 9;
  mocks.pairings = [assignedMath];
  page.rerender(content());
  expect(screen.getByRole("dialog")).toBe(timed);
  expect(mocks.assign).not.toHaveBeenCalled();
  fireEvent.click(
    within(timed).getByRole("button", { name: "Confirm release" }),
  );
  const review = screen.getByRole("dialog", {
    name: "Assignment consequences",
  });
  const captured = review.getAttribute("data-payload");
  let rejectWrite!: (failure: Error) => void;
  mocks.assign.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectWrite = reject;
      }),
  );
  const confirm = mocks.assignmentConfirm!;
  let first!: Promise<unknown>;
  act(() => {
    first = Promise.resolve(confirm("qualification-ticket"));
    void first.catch(() => undefined);
    void confirm("qualification-ticket");
  });
  expect(mocks.assign).toHaveBeenCalledOnce();
  mocks.currentVersion = 10;
  page.rerender(content());
  expect(screen.getByRole("dialog")).toBe(review);
  expect(review.getAttribute("aria-busy")).toBe("true");
  expect(
    within(review).getByRole<HTMLButtonElement>("button", {
      name: "Cancel assignment",
    }).disabled,
  ).toBe(true);
  const failure = new Error(
    "This subject is already assigned. Refresh the page.",
  );
  mocks.assignError = failure;
  await act(async () => {
    rejectWrite(failure);
    await first.catch(() => undefined);
  });
  expect(within(review).getByRole("alert").textContent).toBe(failure.message);
  expect(review.getAttribute("data-payload")).toBe(captured);
  expect(mocks.assign).toHaveBeenCalledOnce();
  mocks.assign.mockRejectedValue(failure);
  fireEvent.click(
    within(review).getByRole("button", { name: "Confirm assignment" }),
  );
  await waitFor(() => expect(mocks.assign).toHaveBeenCalledTimes(2));
  expect(mocks.assign.mock.calls[1]?.[0]).toEqual(
    mocks.assign.mock.calls[0]?.[0],
  );
});

it("does not resurrect an assignment confirmation after explicit read-only revocation and restored access", async () => {
  mocks.invalid = false;
  mocks.extraSubjects = [{ id: "physics", name: "Physics" }];
  const page = render(content());
  reviewSubjectAssignment();
  const captured = mocks.assignmentConfirm!;
  page.rerender(content(false, true));
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => {
    await captured("qualification-ticket");
  });
  expect(mocks.assign).not.toHaveBeenCalled();
  page.rerender(content());
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => {
    await captured("qualification-ticket");
  });
  expect(mocks.assign).not.toHaveBeenCalled();
});

it("treats a queued assignment proposal as accepted and retries only its failed reads", async () => {
  mocks.invalid = false;
  mocks.role = "ADMIN";
  mocks.extraSubjects = [{ id: "physics", name: "Physics" }];
  mocks.assign.mockRejectedValue({
    data: { approvalId: "assignment-proposal" },
  });
  mocks.invalidateTutees.mockRejectedValue(new Error("Offline after queue"));
  render(content());
  fireEvent.click(
    within(reviewSubjectAssignment()).getByRole("button", {
      name: "Confirm assignment",
    }),
  );
  await screen.findByRole("button", { name: en.signupEditing.retryRefresh });
  expect(
    screen
      .getByRole("link", { name: en.signupEditing.queued })
      .getAttribute("href"),
  ).toBe("/admin/approvals?request=assignment-proposal");
  expect(screen.queryByText(en.signupEditing.savedRefresh)).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText(en.workflow.resendFailed)).toBeNull();
  expect(
    within(
      screen.getByRole("group", { name: "Mathematics" }),
    ).getByRole<HTMLButtonElement>("button", { name: en.workflow.assign })
      .disabled,
  ).toBe(true);
  mocks.invalidateTutees.mockResolvedValue(undefined);
  fireEvent.click(
    screen.getByRole("button", { name: en.signupEditing.retryRefresh }),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: en.signupEditing.retryRefresh }),
    ).toBeNull(),
  );
  expect(
    screen.getAllByRole("link", { name: en.signupEditing.queued }),
  ).toHaveLength(1);
  expect(mocks.assign).toHaveBeenCalledOnce();
});

it("ignores a late timed assignment ticket after access is revoked and restored", async () => {
  mocks.invalid = false;
  const page = render(content());
  openSubjectAssignment();
  const staleTimedConfirm = mocks.timedConfirm!;
  page.rerender(content(false, true));
  expect(screen.queryByRole("dialog")).toBeNull();
  page.rerender(content());
  await act(async () => {
    await staleTimedConfirm("stale-ticket");
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.assign).not.toHaveBeenCalled();
  openSubjectAssignment();
  await act(async () => {
    await staleTimedConfirm("stale-ticket");
  });
  expect(
    screen.queryByRole("dialog", { name: "Assignment consequences" }),
  ).toBeNull();
  expect(mocks.assign).not.toHaveBeenCalled();
});

it("retains read-only assignment recovery when access changes during an accepted write", async () => {
  mocks.invalid = false;
  mocks.invalidateTutees.mockRejectedValue(new Error("Read unavailable"));
  let accept!: (value: { ok: boolean; emailSent: boolean }) => void;
  mocks.assign.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        accept = resolve;
      }),
  );
  const page = render(content());
  fireEvent.click(
    within(reviewSubjectAssignment()).getByRole("button", {
      name: "Confirm assignment",
    }),
  );
  expect(mocks.assign).toHaveBeenCalledOnce();
  page.rerender(content(false, true));
  await act(async () => {
    accept({ ok: true, emailSent: true });
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  await screen.findByRole("button", { name: en.signupEditing.retryRefresh });
  page.rerender(content());
  mocks.invalidateTutees.mockResolvedValue(undefined);
  fireEvent.click(
    screen.getByRole("button", { name: en.signupEditing.retryRefresh }),
  );
  await waitFor(() =>
    expect(screen.queryByText(en.signupEditing.savedRefresh)).toBeNull(),
  );
  expect(mocks.assign).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "moves invalid requests between Closed and Needs review on appeal updates (legacy=%s)",
  (legacy) => {
    mocks.survey = !legacy;
    const view = render(content(legacy));
    expect(
      screen
        .getByRole("button", { name: en.workflow.requestFilter.open })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.click(
      screen.getByRole("button", { name: en.workflow.requestFilter.all }),
    );
    expect(screen.getByRole("tab", { name: /^Closed 1$/ })).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: /^Needs matching 0$/ }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /^Closed 1$/ }));
    mocks.appealState = "PENDING";
    mocks.legacyAppeal = true;
    view.rerender(content(legacy));
    expect(
      screen
        .getByRole("tab", { name: /^Closed 0$/ })
        .getAttribute("aria-selected"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: /^Needs review 1$/ }));
    expect(screen.queryByText(en.workflow.emptySection)).toBeNull();
    if (!legacy) expect(screen.getByText("Synthetic correction")).toBeTruthy();
    else {
      const menu = openActionsMenu();
      expect(
        within(menu).getByRole("menuitem", { name: "Review invalid flag" }),
      ).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });
    }
    mocks.appealState = "REJECTED";
    mocks.legacyAppeal = false;
    view.rerender(content(legacy));
    expect(screen.getByRole("tab", { name: /^Needs review 0$/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /^Closed 1$/ }));
    expect(screen.getByText("Invalid entry")).toBeTruthy();
    mocks.invalid = false;
    mocks.assigned = true;
    view.rerender(content(legacy));
    expect(screen.getByRole("tab", { name: /^Closed 0$/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /^Assigned 1$/ }));
    expect(
      screen.getByText(
        legacy ? /Legacy public student/ : "Public survey student",
      ),
    ).toBeTruthy();
  },
);

it("moves an assigned request into review and returns it after a declined withdrawal", () => {
  mocks.invalid = false;
  mocks.assigned = true;
  mocks.reviewState = "PENDING";
  const view = render(content());
  expect(screen.getByRole("tab", { name: /^Assigned 0$/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: /^Needs review 1$/ }));
  expect(screen.getByText("Synthetic withdrawal")).toBeTruthy();
  expect(document.getElementById("request-survey-survey-1")).toBeTruthy();
  mocks.reviewState = "DENIED";
  view.rerender(content());
  expect(screen.getByRole("tab", { name: /^Needs review 0$/ })).toBeTruthy();
  expect(screen.getByRole("tab", { name: /^Closed 0$/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: /^Assigned 1$/ }));
  expect(screen.getByText("Existing Tutor")).toBeTruthy();
});

it("reveals an invalid survey notification in Needs review while its appeal is pending", () => {
  mocks.appealState = "PENDING";
  window.history.replaceState(
    null,
    "",
    "/admin/requests#request-survey-survey-1",
  );
  const view = render(
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      {content()}
    </SessionViewProvider>,
  );
  expect(
    screen
      .getByRole("tab", { name: /^Needs review 1$/ })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(document.querySelectorAll("#request-survey-survey-1")).toHaveLength(1);
  expect(screen.getByText("Synthetic correction")).toBeTruthy();
  expect(screen.getByRole("tab", { name: /^Closed 0$/ })).toBeTruthy();
  view.unmount();
  window.history.replaceState(null, "", "/");
});

it.each([
  { invalid: false, state: "OPEN", expected: /^Assigned 1$/ },
  { invalid: true, state: "INVALID_REJECTED", expected: /^Closed 1$/ },
])(
  "does not revive an obsolete pending appeal (invalid=$invalid, state=$state)",
  ({ invalid, state, expected }) => {
    mocks.invalid = invalid;
    mocks.state = state;
    mocks.assigned = true;
    mocks.appealState = "PENDING";
    render(content());
    if (invalid) {
      fireEvent.click(
        screen.getByRole("button", { name: en.workflow.requestFilter.all }),
      );
    }
    expect(screen.getByRole("tab", { name: /^Needs review 0$/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: expected })).toBeTruthy();
  },
);

it.each(["en", "zh"] as const)(
  "hides unverified self-service requests under the default %s Open filter and reveals them under Unverified or All",
  (locale) => {
    mocks.invalid = false;
    mocks.verified = false;
    const messages = locale === "zh" ? zh : en;
    const view = render(content(false, false, locale));
    const openBtn = screen.getByRole("button", {
      name: messages.workflow.requestFilter.open,
    });
    const unverifiedBtn = screen.getByRole("button", {
      name: messages.workflow.requestFilter.unverified,
    });
    const invalidBtn = screen.getByRole("button", {
      name: messages.workflow.requestFilter.invalid,
    });
    const allBtn = screen.getByRole("button", {
      name: messages.workflow.requestFilter.all,
    });
    expect(openBtn.getAttribute("aria-pressed")).toBe("true");
    expect(invalidBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByText("Public survey student")).toBeNull();
    expect(
      screen.getByRole("tab", { name: `${messages.workflow.matching} 0` }),
    ).toBeTruthy();

    fireEvent.click(unverifiedBtn);
    expect(unverifiedBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Public survey student")).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: `${messages.workflow.matching} 1` }),
    ).toBeTruthy();

    fireEvent.click(allBtn);
    expect(allBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Public survey student")).toBeTruthy();

    // Once verified, the request appears under Open and disappears under Unverified.
    mocks.verified = true;
    view.rerender(content(false, false, locale));
    fireEvent.click(unverifiedBtn);
    expect(screen.queryByText("Public survey student")).toBeNull();
    fireEvent.click(openBtn);
    expect(screen.getByText("Public survey student")).toBeTruthy();
  },
);

it("hides unverified observer requests by null emailVerifiedAt without comparing masked emails", () => {
  mocks.survey = false;
  mocks.invalid = false;
  mocks.legacyEmail = "Private";
  mocks.legacyUser = {
    email: "Private",
    emailVerifiedAt: null,
  };
  render(content(true, true));
  expect(
    screen
      .getByRole("button", { name: en.workflow.requestFilter.open })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(screen.queryByText(/Legacy public student/)).toBeNull();
  fireEvent.click(
    screen.getByRole("button", {
      name: en.workflow.requestFilter.unverified,
    }),
  );
  expect(screen.getByText(/Legacy public student/)).toBeTruthy();
  expect(screen.queryByText(/^Email:/)).toBeNull();
});

it("keeps pending appeals on unverified requests visible in Needs review under the default filter", () => {
  mocks.verified = false;
  mocks.invalid = true;
  mocks.appealState = "PENDING";
  render(content());
  expect(screen.getByRole("tab", { name: /^Needs review 1$/ })).toBeTruthy();
  expect(screen.getByRole("tab", { name: /^Closed 0$/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: /^Needs review 1$/ }));
  expect(screen.getByText("Synthetic correction")).toBeTruthy();
});

it("reveals an unverified survey notification by reconciling the request filter to all", () => {
  mocks.invalid = false;
  mocks.verified = false;
  window.history.replaceState(
    null,
    "",
    "/admin/requests#request-survey-survey-1",
  );
  const view = render(
    <SessionViewProvider identity="head" pathname="/admin/requests" verified>
      {content()}
    </SessionViewProvider>,
  );
  expect(screen.getByText("Public survey student")).toBeTruthy();
  expect(
    screen
      .getByRole("button", { name: en.workflow.requestFilter.all })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  view.unmount();
  window.history.replaceState(null, "", "/");
});

it("retains an open invalidity draft when an unverified request confirms under the Unverified filter", () => {
  mocks.invalid = false;
  mocks.verified = false;
  const view = render(content());
  fireEvent.click(
    screen.getByRole("button", {
      name: en.workflow.requestFilter.unverified,
    }),
  );
  fireEvent.click(
    within(openActionsMenu()).getByRole("menuitem", { name: "Flag invalid" }),
  );
  fireEvent.change(within(screen.getByRole("dialog")).getByRole("textbox"), {
    target: { value: "Pending unverified flag draft" },
  });
  mocks.verified = true;
  view.rerender(content());
  expect(
    within(screen.getByRole("tabpanel")).queryByText("Public survey student"),
  ).toBeNull();
  expect(
    within(screen.getByRole("dialog")).getByRole<HTMLTextAreaElement>("textbox")
      .value,
  ).toBe("Pending unverified flag draft");
});

it("clears Assignment mutation errors on cancel, reopen, and tutor switch without allowing mid-flight cancel (#1318)", async () => {
  mocks.invalid = false;
  let rejectPending!: (error: Error) => void;
  mocks.assign.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectPending = reject;
      }),
  );
  render(content());

  const mathRow = screen.getByRole("group", { name: "Mathematics" });
  const select = within(mathRow).getByRole<HTMLSelectElement>("combobox");

  // Select Tutor A -> resets, open TimedActionDialog -> confirm -> WorkloadAssignmentConfirmation.
  fireEvent.change(select, { target: { value: "chosen-tutor" } });
  const resetsAfterSelect = mocks.assignReset.mock.calls.length;
  expect(resetsAfterSelect).toBeGreaterThanOrEqual(1);

  fireEvent.click(
    within(mathRow).getByRole("button", { name: en.workflow.assign }),
  );
  const timedDialog = screen.getByRole("dialog");
  expect(within(timedDialog).queryByRole("alert")).toBeNull();
  fireEvent.click(
    within(timedDialog).getByRole("button", { name: "Confirm release" }),
  );
  const workloadDialog = screen.getByRole("dialog", {
    name: "Assignment consequences",
  });
  expect(within(workloadDialog).queryByRole("alert")).toBeNull();

  // Hold assign pending -> cancel is blocked and does not call reset mid-flight.
  const resetsBeforeConfirm = mocks.assignReset.mock.calls.length;
  fireEvent.click(
    within(workloadDialog).getByRole("button", { name: "Confirm assignment" }),
  );
  await waitFor(() =>
    expect(workloadDialog.getAttribute("aria-busy")).toBe("true"),
  );
  expect(
    within(workloadDialog).getByRole<HTMLButtonElement>("button", {
      name: "Cancel assignment",
    }).disabled,
  ).toBe(true);
  act(() => {
    mocks.assignmentCancel?.();
  });
  expect(
    screen.getByRole("dialog", { name: "Assignment consequences" }),
  ).toBe(workloadDialog);
  expect(mocks.assignReset).toHaveBeenCalledTimes(resetsBeforeConfirm);

  // Reject -> WorkloadAssignmentConfirmation stays open showing the error banner.
  await act(async () => {
    rejectPending(new Error("Tutor A unavailable"));
  });
  await waitFor(() =>
    expect(within(workloadDialog).getByRole("alert").textContent).toBe(
      "Tutor A unavailable",
    ),
  );

  // Cancel WorkloadAssignmentConfirmation -> resets error and closes.
  fireEvent.click(
    within(workloadDialog).getByRole("button", { name: "Cancel assignment" }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.assignReset.mock.calls.length).toBeGreaterThan(
    resetsBeforeConfirm,
  );

  // Switch to Tutor B and open TimedActionDialog -> clean dialog, no leaked error.
  const resetsBeforeSwitch = mocks.assignReset.mock.calls.length;
  fireEvent.change(select, { target: { value: "other-tutor" } });
  expect(mocks.assignReset.mock.calls.length).toBeGreaterThan(
    resetsBeforeSwitch,
  );
  fireEvent.click(
    within(mathRow).getByRole("button", { name: en.workflow.assign }),
  );
  const timedDialog2 = screen.getByRole("dialog");
  expect(within(timedDialog2).queryByRole("alert")).toBeNull();

  // Cancel TimedActionDialog -> also calls assign.reset() and closes cleanly.
  const resetsBeforeTimedCancel = mocks.assignReset.mock.calls.length;
  fireEvent.click(
    within(timedDialog2).getByRole("button", { name: "Cancel release" }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.assignReset.mock.calls.length).toBeGreaterThan(
    resetsBeforeTimedCancel,
  );

  // Fail again and switch tutor directly without cancelling -> clears error for the next confirmation.
  mocks.assign.mockRejectedValueOnce(new Error("Tutor B conflict"));
  fireEvent.click(
    within(mathRow).getByRole("button", { name: en.workflow.assign }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Confirm release" }));
  const workloadDialog2 = screen.getByRole("dialog", {
    name: "Assignment consequences",
  });
  fireEvent.click(
    within(workloadDialog2).getByRole("button", { name: "Confirm assignment" }),
  );
  await waitFor(() =>
    expect(within(workloadDialog2).getByRole("alert").textContent).toBe(
      "Tutor B conflict",
    ),
  );
  fireEvent.change(select, { target: { value: "chosen-tutor" } });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(
    within(mathRow).getByRole("button", { name: en.workflow.assign }),
  );
  expect(within(screen.getByRole("dialog")).queryByRole("alert")).toBeNull();
});

it("clears RequestCard assignSignup errors on cancel, choice switch, and tutor change while blocking mid-flight cancel and preserving queued approvals (#1318)", async () => {
  mocks.survey = false;
  mocks.invalid = false;
  mocks.legacySecondChoice = { id: "physics", name: "Physics" };
  let rejectPending!: (error: Error) => void;
  mocks.assignSignup.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectPending = reject;
      }),
  );

  render(content(true));

  const selects = screen.getAllByRole<HTMLSelectElement>("combobox");
  const assignButtons = screen.getAllByRole<HTMLButtonElement>("button", {
    name: en.workflow.assign,
  });
  expect(selects).toHaveLength(2);
  expect(assignButtons).toHaveLength(2);

  // Pick a tutor for Choice 1 (Mathematics) and open WorkloadAssignmentConfirmation.
  fireEvent.change(selects[0]!, { target: { value: "chosen-tutor" } });
  fireEvent.click(assignButtons[0]!);
  const dialog1 = screen.getByRole("dialog", {
    name: "Assignment consequences",
  });
  expect(within(dialog1).queryByRole("alert")).toBeNull();

  // Hold pending -> cancel is blocked and reset is not called mid-flight.
  const resetsBeforePending = mocks.assignSignupReset.mock.calls.length;
  fireEvent.click(
    within(dialog1).getByRole("button", { name: "Confirm assignment" }),
  );
  await waitFor(() => expect(dialog1.getAttribute("aria-busy")).toBe("true"));
  expect(
    within(dialog1).getByRole<HTMLButtonElement>("button", {
      name: "Cancel assignment",
    }).disabled,
  ).toBe(true);
  act(() => {
    mocks.assignmentCancel?.();
  });
  expect(
    screen.getByRole("dialog", { name: "Assignment consequences" }),
  ).toBe(dialog1);
  expect(mocks.assignSignupReset).toHaveBeenCalledTimes(resetsBeforePending);

  // Reject -> dialog stays open with the error banner.
  await act(async () => {
    rejectPending(new Error("Mathematics slot already full"));
  });
  await waitFor(() =>
    expect(within(dialog1).getByRole("alert").textContent).toBe(
      "Mathematics slot already full",
    ),
  );

  // Cancel -> calls reset(), closes dialog, and removes stale error from card too.
  fireEvent.click(
    within(dialog1).getByRole("button", { name: "Cancel assignment" }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("Mathematics slot already full")).toBeNull();
  expect(mocks.assignSignupReset.mock.calls.length).toBeGreaterThan(
    resetsBeforePending,
  );

  // Pick a tutor for Choice 2 (Physics) and open confirmation -> clean dialog with no leaked error.
  fireEvent.change(selects[1]!, { target: { value: "other-tutor" } });
  fireEvent.click(assignButtons[1]!);
  const dialog2 = screen.getByRole("dialog", {
    name: "Assignment consequences",
  });
  expect(within(dialog2).queryByRole("alert")).toBeNull();

  // Fail Choice 2, then open Choice 1 directly without cancelling -> resets error cleanly.
  mocks.assignSignup.mockRejectedValueOnce(new Error("Physics failed"));
  fireEvent.click(
    within(dialog2).getByRole("button", { name: "Confirm assignment" }),
  );
  await waitFor(() =>
    expect(within(dialog2).getByRole("alert").textContent).toBe(
      "Physics failed",
    ),
  );
  const resetsBeforeSwitch = mocks.assignSignupReset.mock.calls.length;
  fireEvent.click(assignButtons[0]!);
  expect(mocks.assignSignupReset.mock.calls.length).toBeGreaterThan(
    resetsBeforeSwitch,
  );
  const dialog3 = screen.getByRole("dialog", {
    name: "Assignment consequences",
  });
  expect(within(dialog3).queryByRole("alert")).toBeNull();

  // Coordinator queued approval resets the mutation, closes the dialog, and still shows QueuedApprovalNotice on the card.
  const resetsBeforeQueued = mocks.assignSignupReset.mock.calls.length;
  mocks.assignSignup.mockRejectedValueOnce({
    data: { approvalId: "legacy-proposal-99" },
  });
  fireEvent.click(
    within(dialog3).getByRole("button", { name: "Confirm assignment" }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mocks.assignSignupReset).toHaveBeenCalledTimes(resetsBeforeQueued + 1);
  expect(
    screen
      .getByRole("link", { name: en.approvals.viewRequest })
      .getAttribute("href"),
  ).toBe("/admin/approvals?request=legacy-proposal-99");
});

it("never invokes staff-only masked email comparison when rendering legacy requests for read-only observers", () => {
  mocks.survey = false;
  mocks.invalid = false;
  mocks.legacyEmail = "a***@s***.edu";
  mocks.legacyOwner = {
    email: "a***@s***.edu",
    emailVerifiedAt: new Date("2026-10-01T00:00:00Z"),
  };

  render(content(true, true));
  expect(mocks.requestEmailStatus).not.toHaveBeenCalled();

  cleanup();
  render(content(true, false));
  expect(mocks.requestEmailStatus).toHaveBeenCalled();
});
