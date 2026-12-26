/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import messages from "../../../messages/en.json";
import { RecordTransfer } from "./record-transfer";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
const mocks = vi.hoisted(() => ({
  invalidate: vi.fn(),
  preview: vi.fn(),
  previewReset: vi.fn(),
  import: vi.fn(),
  importReset: vi.fn(),
  importOnSuccess: undefined as (() => Promise<void> | void) | undefined,
  data: undefined as
    | undefined
    | {
        ticket: string;
        summary: { table: string; created: number; skipped: number }[];
      },
  importData: undefined as
    | undefined
    | { summary: { table: string; created: number; skipped: number }[] },
  importError: null as null | { message: string },
  error: null as null | { message: string },
  pending: false,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({ invalidate: mocks.invalidate }),
    recordTransfer: {
      preview: {
        useMutation: () => ({
          mutate: mocks.preview,
          reset: mocks.previewReset,
          data: mocks.data,
          error: mocks.error,
          isPending: mocks.pending,
        }),
      },
      import: {
        useMutation: (options?: {
          onSuccess?: () => Promise<void> | void;
        }) => {
          mocks.importOnSuccess = options?.onSuccess;
          return {
            mutate: mocks.import,
            reset: mocks.importReset,
            data: mocks.importData,
            error: mocks.importError,
            isPending: false,
          };
        },
      },
      export: {
        useMutation: () => ({
          reset: vi.fn(),
          mutateAsync: vi.fn(),
          error: null,
          isPending: false,
        }),
      },
    },
  },
}));
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <NextIntlClientProvider locale="en" messages={messages}>
    {children}
  </NextIntlClientProvider>
);
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  mocks.data = undefined;
  mocks.importData = undefined;
  mocks.importError = null;
  mocks.error = null;
  mocks.pending = false;
  mocks.importOnSuccess = undefined;
  mocks.invalidate.mockReset().mockResolvedValue(undefined);
});

it("requires selected files, then sends file content for preview", async () => {
  render(<RecordTransfer />, { wrapper });
  const button = screen.getByRole<HTMLButtonElement>("button", {
    name: "Preview import",
  });
  expect(button.disabled).toBe(true);
  const file = new File(["id,englishName\np,Past Tutor"], "Tutor.csv");
  Object.defineProperty(file, "text", {
    value: async () => "id,englishName\np,Past Tutor",
  });
  fireEvent.change(screen.getByLabelText(/CSV files or a ZIP archive/), {
    target: { files: [file] },
  });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  expect(mocks.preview).toHaveBeenCalledWith({
    files: [{ name: "Tutor.csv", text: "id,englishName\np,Past Tutor" }],
  });
});

it("requires explicit confirmation and clears authorization when files change", () => {
  let perfNow = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => perfNow);
  mocks.data = {
    ticket: "ticket",
    summary: [{ table: "Tutor", created: 2, skipped: 1 }],
  };
  render(<RecordTransfer />, { wrapper });
  const button = screen.getByRole<HTMLButtonElement>("button", {
    name: "Confirm in 3s",
  });
  expect(button.disabled).toBe(true);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.change(
    screen.getByLabelText(new RegExp(`^${messages.actionReview.reasonLabel}`)),
    { target: { value: "Historical migration archive import" } },
  );
  expect(button.disabled).toBe(true);
  perfNow += INTERVENTION_REVIEW_DELAY_MS;
  act(() => {
    fireEvent(window, new Event("focus"));
  });
  expect(button.disabled).toBe(false);
  expect(button.textContent).toBe("Import records");
  fireEvent.click(button);
  expect(mocks.import).toHaveBeenCalledWith({
    files: [],
    ticket: "ticket",
    reason: "Historical migration archive import",
  });
  fireEvent.change(screen.getByLabelText(/CSV files or a ZIP archive/), {
    target: { files: [] },
  });
  expect(button.disabled).toBe(true);
  expect(mocks.previewReset).toHaveBeenCalled();
});

it("displays row errors and locks input while validation is pending", () => {
  mocks.error = { message: "Tutor.csv, row 2: unknown status." };
  mocks.pending = true;
  render(<RecordTransfer />, { wrapper });
  const alert = screen.getByRole("alert");
  expect(alert.getAttribute("data-toast-tone")).toBe("error");
  expect(alert.textContent).toContain("row 2");
  expect(
    screen.getByLabelText<HTMLInputElement>(/CSV files or a ZIP archive/)
      .disabled,
  ).toBe(true);
});

it("wraps the summary table in keyboard-scrollable ScrollTable and routes import feedback through StatusToast (#1043, #1028)", () => {
  mocks.data = {
    ticket: "ticket-1",
    summary: [{ table: "Tutor", created: 2, skipped: 1 }],
  };
  mocks.importError = { message: "Import rejected" };
  const view = render(<RecordTransfer />, { wrapper });

  const previewRegion = screen.getByRole("region", {
    name: messages.recordTransfer.previewTitle,
  });
  expect(previewRegion.tabIndex).toBe(0);
  expect(screen.getByText(messages.uiPatterns.scrollTable)).toBeTruthy();

  const errToast = screen.getByRole("alert");
  expect(errToast.getAttribute("data-toast-tone")).toBe("error");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
  expect(mocks.importReset).toHaveBeenCalledTimes(1);
  expect(mocks.previewReset).not.toHaveBeenCalled();

  mocks.importError = null;
  mocks.importData = { summary: [{ table: "Tutor", created: 2, skipped: 0 }] };
  view.rerender(<RecordTransfer />);
  const completeRegion = screen.getByRole("region", {
    name: messages.recordTransfer.complete,
  });
  expect(completeRegion.tabIndex).toBe(0);
  const statusToast = screen.getByRole("status");
  expect(statusToast.getAttribute("data-toast-tone")).toBe("success");
  expect(statusToast.textContent).toContain(messages.recordTransfer.success);
  expect(view.container.innerHTML).not.toContain("emerald-");

  fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
  expect(screen.queryByRole("status")).toBeNull();
  expect(mocks.importReset).toHaveBeenCalledTimes(1);
  expect(
    screen.getByRole("region", { name: messages.recordTransfer.complete }),
  ).toBeTruthy();
});

it("blocks same-tick double-submit on import and offers read-only Retry refresh when post-import invalidation fails", async () => {
  let perfNow = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => perfNow);
  mocks.data = {
    ticket: "ticket-2",
    summary: [{ table: "Tutor", created: 1, skipped: 0 }],
  };
  mocks.invalidate.mockRejectedValueOnce(new Error("Cache refresh failed"));
  render(<RecordTransfer />, { wrapper });

  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.change(
    screen.getByLabelText(new RegExp(`^${messages.actionReview.reasonLabel}`)),
    { target: { value: "Historical archive import" } },
  );
  perfNow += INTERVENTION_REVIEW_DELAY_MS;
  act(() => {
    fireEvent(window, new Event("focus"));
  });

  const importBtn = screen.getByRole("button", {
    name: messages.recordTransfer.importButton,
  });
  act(() => {
    fireEvent.click(importBtn);
    fireEvent.click(importBtn);
  });
  expect(mocks.import).toHaveBeenCalledTimes(1);

  await act(async () => {
    await mocks.importOnSuccess?.();
  });
  expect(screen.getByRole("alert").textContent).toContain(
    messages.profileCompletion.refreshFailed,
  );

  mocks.invalidate.mockResolvedValueOnce(undefined);
  fireEvent.click(
    screen.getByRole("button", { name: messages.profileCompletion.retryRefresh }),
  );
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(mocks.import).toHaveBeenCalledTimes(1);
  expect(mocks.invalidate).toHaveBeenCalledTimes(2);
});
