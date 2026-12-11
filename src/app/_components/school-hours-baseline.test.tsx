/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RouterOutputs } from "~/trpc/react";
import en from "../../../messages/en.json";
import { SchoolHoursBaselineEditor } from "./school-hours-baseline";
import { useActionReview } from "./ui/action-review";

type Basis = RouterOutputs["schoolHours"]["baselinePreview"];

const mocks = vi.hoisted(() => ({
  reviewBaseline: vi.fn(),
  reload: vi.fn<() => Promise<Basis>>(),
  refresh: vi.fn<() => Promise<Basis>>(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    schoolHours: {
      reviewBaseline: {
        useMutation: () => ({ mutateAsync: mocks.reviewBaseline }),
      },
    },
  },
}));

const zero = { earned: 0, extras: 0, deductions: 0, crew: 0 };

function makeParticipant(
  overrides: Partial<Basis["participants"][number]> = {},
): Basis["participants"][number] {
  return {
    beneficiaryId: "alex",
    exportName: "Alex",
    schoolAccountKey: null,
    current: { earned: 6, extras: 0.5, deductions: 0, crew: 1 },
    alreadyReported: null,
    needsReview: true,
    sourceCount: 3,
    carryHours: "0",
    ...overrides,
  };
}

function makeBasis(overrides: Partial<Basis> = {}): Basis {
  return {
    archivedSourceCount: 0,
    contentHash: "a".repeat(64),
    baselineVersion: 1,
    headReportId: "head-1",
    blockers: [],
    participants: [
      makeParticipant({ beneficiaryId: "alex", exportName: "Alex" }),
      makeParticipant({ beneficiaryId: "blair", exportName: "Blair" }),
    ],
    ...overrides,
  };
}

function Harness({
  basis,
  canReview = true,
  blocked = false,
}: {
  basis: Basis;
  canReview?: boolean;
  blocked?: boolean;
}) {
  const review = useActionReview();
  return (
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <SchoolHoursBaselineEditor
        basis={basis}
        canReview={canReview}
        blocked={blocked}
        review={review}
        reload={mocks.reload}
        refresh={mocks.refresh}
      />
      {review.dialog}
    </NextIntlClientProvider>
  );
}

function openPersonDialog(name: string, label = en.schoolHours.reviewPerson) {
  fireEvent.click(
    screen.getByRole("button", { name: `${label}: ${name}` }),
  );
  return screen.getByRole("dialog");
}

function fillPersonDraft(
  dialog: HTMLElement,
  values: {
    accountKey?: string;
    earned?: string;
    extras?: string;
    deductions?: string;
    crew?: string;
    reviewed?: boolean;
  },
) {
  if (values.accountKey !== undefined) {
    fireEvent.change(
      within(dialog).getByLabelText(en.schoolHours.schoolAccount),
      { target: { value: values.accountKey } },
    );
  }
  if (values.earned !== undefined) {
    fireEvent.change(within(dialog).getByLabelText(en.schoolHours.earned), {
      target: { value: values.earned },
    });
  }
  if (values.extras !== undefined) {
    fireEvent.change(within(dialog).getByLabelText(en.schoolHours.extras), {
      target: { value: values.extras },
    });
  }
  if (values.deductions !== undefined) {
    fireEvent.change(
      within(dialog).getByLabelText(en.schoolHours.deductions),
      { target: { value: values.deductions } },
    );
  }
  if (values.crew !== undefined) {
    fireEvent.change(within(dialog).getByLabelText(en.schoolHours.crew), {
      target: { value: values.crew },
    });
  }
  if (values.reviewed !== undefined) {
    const checkbox = within(dialog).getByLabelText<HTMLInputElement>(
      en.schoolHours.personAcknowledgement,
    );
    if (checkbox.checked !== values.reviewed) fireEvent.click(checkbox);
  }
}

beforeEach(() => {
  mocks.reviewBaseline.mockReset().mockResolvedValue({ ok: true });
  mocks.reload.mockReset();
  mocks.refresh.mockReset();
});

afterEach(cleanup);

it("enforces read-only access for non-admins and disables editing while blocked/loading", () => {
  const basis = makeBasis({
    archivedSourceCount: 2,
    blockers: [
      {
        code: "BASELINE_REQUIRED",
        message: "Review opening balances.",
        beneficiaryId: "alex",
      },
    ],
  });
  const view = render(<Harness basis={basis} canReview={false} />);

  expect(screen.getByText(en.schoolHours.adminReviewRequired)).toBeTruthy();
  expect(
    screen.getByText(/2 imported historical records stay in history/),
  ).toBeTruthy();
  expect(
    screen.getByText(en.schoolHours.blockers.BASELINE_REQUIRED),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.schoolHours.confirmBaseline }),
  ).toBeNull();

  const dialog = openPersonDialog("Alex");
  const accountInput = within(dialog).getByLabelText<HTMLInputElement>(
    en.schoolHours.schoolAccount,
  );
  expect(accountInput.closest("fieldset")?.disabled).toBe(true);
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.tablePatterns.close }),
  );

  // Blocked (e.g., parent loading/refreshing) disables batch submission controls.
  view.rerender(<Harness basis={basis} canReview blocked />);
  const reasonTextarea = screen.getByLabelText<HTMLTextAreaElement>(
    en.schoolHours.baselineReason,
  );
  expect(
    reasonTextarea.disabled || Boolean(reasonTextarea.closest("fieldset")?.disabled),
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.schoolHours.confirmBaseline,
    }).disabled,
  ).toBe(true);
});

it("keeps blank opening values unprefilled and validates account key, non-negative numbers, reason, and acknowledgements", () => {
  render(<Harness basis={makeBasis()} />);

  const submitBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: en.schoolHours.confirmBaseline,
  });
  expect(submitBtn.disabled).toBe(true);
  expect(screen.getByRole("status").textContent).toContain(
    "0 individuals selected",
  );

  fireEvent.change(screen.getByLabelText(en.schoolHours.baselineReason), {
    target: { value: "Verified with school ledger" },
  });
  fireEvent.click(
    screen.getByLabelText(en.schoolHours.baselineAcknowledgement),
  );
  expect(submitBtn.disabled).toBe(true);

  const dialog = openPersonDialog("Alex");
  // Inputs start empty rather than silently prefilling 0.
  expect(
    within(dialog).getByLabelText<HTMLInputElement>(en.schoolHours.earned)
      .value,
  ).toBe("");

  // Negative value keeps submission invalid.
  fillPersonDraft(dialog, {
    accountKey: "acct-alex",
    earned: "-1",
    extras: "0",
    deductions: "0",
    crew: "0",
    reviewed: true,
  });
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.tablePatterns.close }),
  );
  expect(screen.getByRole("status").textContent).toContain(
    "1 individuals selected",
  );
  expect(submitBtn.disabled).toBe(true);

  // Fixing negative value to valid non-negative number enables submit.
  const reopened = openPersonDialog("Alex");
  fillPersonDraft(reopened, { earned: "4" });
  fireEvent.click(
    within(reopened).getByRole("button", { name: en.tablePatterns.close }),
  );
  expect(submitBtn.disabled).toBe(false);

  // Blank reason disables submit again.
  fireEvent.change(screen.getByLabelText(en.schoolHours.baselineReason), {
    target: { value: "   " },
  });
  expect(submitBtn.disabled).toBe(true);
});

it("saves a reviewed batch and preserves another participant's unsubmitted draft across refresh", async () => {
  const initialBasis = makeBasis();
  const refreshedBasis = makeBasis({
    baselineVersion: 2,
    contentHash: "b".repeat(64),
    participants: [
      makeParticipant({
        beneficiaryId: "alex",
        exportName: "Alex",
        schoolAccountKey: "acct-alex",
        alreadyReported: { earned: 3, extras: 0.5, deductions: 0, crew: 1 },
        needsReview: false,
      }),
      makeParticipant({ beneficiaryId: "blair", exportName: "Blair" }),
    ],
  });
  mocks.refresh.mockResolvedValueOnce(refreshedBasis);

  render(<Harness basis={initialBasis} />);

  // Complete Alex's review.
  const alexDialog = openPersonDialog("Alex");
  fillPersonDraft(alexDialog, {
    accountKey: "  acct-alex  ",
    earned: "3",
    extras: "0.5",
    deductions: "0",
    crew: "1",
    reviewed: true,
  });
  fireEvent.click(
    within(alexDialog).getByRole("button", { name: en.tablePatterns.close }),
  );

  // Start drafting Blair without marking reviewed.
  const blairDialog = openPersonDialog("Blair");
  fillPersonDraft(blairDialog, {
    accountKey: "acct-blair",
    earned: "2",
    reviewed: false,
  });
  fireEvent.click(
    within(blairDialog).getByRole("button", { name: en.tablePatterns.close }),
  );

  fireEvent.change(screen.getByLabelText(en.schoolHours.baselineReason), {
    target: { value: "  Confirmed batch one  " },
  });
  fireEvent.click(
    screen.getByLabelText(en.schoolHours.baselineAcknowledgement),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.schoolHours.confirmBaseline }),
  );

  const reviewDialog = screen.getByRole("dialog");
  expect(
    within(reviewDialog).getByText("1 individual opening balances reviewed"),
  ).toBeTruthy();

  fireEvent.click(
    within(reviewDialog).getByRole("button", {
      name: en.schoolHours.confirmBaseline,
    }),
  );

  await waitFor(() =>
    expect(mocks.reviewBaseline).toHaveBeenCalledWith({
      expectedContentHash: initialBasis.contentHash,
      expectedBaselineVersion: 1,
      reason: "Confirmed batch one",
      acknowledged: true,
      participants: [
        {
          beneficiaryId: "alex",
          schoolAccountKey: "acct-alex",
          earned: 3,
          extras: 0.5,
          deductions: 0,
          crew: 1,
          reviewed: true,
        },
      ],
    }),
  );
  expect(await within(reviewDialog).findByText(en.actionReview.applied)).toBeTruthy();
  fireEvent.click(
    within(reviewDialog).getByRole("button", { name: en.actionReview.close }),
  );

  // Alex is now committed (view-only details); Blair's draft values remain intact.
  expect(screen.getByText(en.schoolHours.baselineCommitted)).toBeTruthy();
  expect(
    screen.getByLabelText<HTMLInputElement>(
      en.schoolHours.baselineAcknowledgement,
    ).checked,
  ).toBe(false);

  const blairAfter = openPersonDialog("Blair");
  expect(
    within(blairAfter).getByLabelText<HTMLInputElement>(
      en.schoolHours.schoolAccount,
    ).value,
  ).toBe("acct-blair");
  expect(
    within(blairAfter).getByLabelText<HTMLInputElement>(en.schoolHours.earned)
      .value,
  ).toBe("2");
  expect(
    within(blairAfter).getByLabelText<HTMLInputElement>(
      en.schoolHours.personAcknowledgement,
    ).checked,
  ).toBe(false);
});

it("displays the translated write error when saving fails", async () => {
  mocks.reviewBaseline.mockRejectedValueOnce(new Error("Database conflict"));
  render(<Harness basis={makeBasis()} />);

  const dialog = openPersonDialog("Alex");
  fillPersonDraft(dialog, {
    accountKey: "acct-alex",
    earned: "1",
    extras: "0",
    deductions: "0",
    crew: "0",
    reviewed: true,
  });
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.tablePatterns.close }),
  );

  fireEvent.change(screen.getByLabelText(en.schoolHours.baselineReason), {
    target: { value: "Initial opening check" },
  });
  fireEvent.click(
    screen.getByLabelText(en.schoolHours.baselineAcknowledgement),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.schoolHours.confirmBaseline }),
  );

  const reviewDialog = screen.getByRole("dialog");
  fireEvent.click(
    within(reviewDialog).getByRole("button", {
      name: en.schoolHours.confirmBaseline,
    }),
  );

  expect(
    await within(reviewDialog).findByText(en.schoolHours.writeFailed),
  ).toBeTruthy();
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it("detects a stale baseline and resets drafts and acknowledgement upon reload", async () => {
  const original = makeBasis({
    participants: [makeParticipant({ beneficiaryId: "alex", exportName: "Alex" })],
  });
  const updated = makeBasis({
    baselineVersion: 2,
    contentHash: "c".repeat(64),
    participants: [
      makeParticipant({
        beneficiaryId: "alex",
        exportName: "Alex",
        schoolAccountKey: "school-alex-2",
        alreadyReported: { ...zero, earned: 5 },
        needsReview: true,
      }),
    ],
  });
  mocks.reload.mockResolvedValueOnce(updated);

  const view = render(<Harness basis={original} />);

  const dialog = openPersonDialog("Alex");
  fillPersonDraft(dialog, {
    accountKey: "unsaved-key",
    earned: "9",
    reviewed: true,
  });
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.tablePatterns.close }),
  );
  fireEvent.click(
    screen.getByLabelText(en.schoolHours.baselineAcknowledgement),
  );

  // Incoming basis version changes -> stale warning appears and batch controls lock.
  view.rerender(<Harness basis={updated} />);
  expect(screen.getByText(en.schoolHours.staleBaseline)).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.schoolHours.confirmBaseline,
    }).disabled,
  ).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: en.schoolHours.reload }));

  await waitFor(() =>
    expect(screen.queryByText(en.schoolHours.staleBaseline)).toBeNull(),
  );
  expect(mocks.reload).toHaveBeenCalledTimes(1);
  expect(
    screen.getByLabelText<HTMLInputElement>(
      en.schoolHours.baselineAcknowledgement,
    ).checked,
  ).toBe(false);

  const reloadedDialog = openPersonDialog("Alex");
  expect(
    within(reloadedDialog).getByLabelText<HTMLInputElement>(
      en.schoolHours.schoolAccount,
    ).value,
  ).toBe("school-alex-2");
  expect(
    within(reloadedDialog).getByLabelText<HTMLInputElement>(
      en.schoolHours.earned,
    ).value,
  ).toBe("5");
  expect(
    within(reloadedDialog).getByLabelText<HTMLInputElement>(
      en.schoolHours.personAcknowledgement,
    ).checked,
  ).toBe(false);
});
