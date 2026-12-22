/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { localizeAccountError } from "~/lib/account-error-message";
import {
  DEFAULT_PROGRAM_TIMING_SETTINGS,
  type SetProgramTimingSettingsInput,
  type VersionedProgramTimingSettings,
} from "~/lib/program-timing";
import { ProgramWriteAdmissionProvider } from "./program-write-admission";
import { ProgramTimingSettings } from "./program-timing-settings";
import { NotificationViewport } from "./ui/top-toast";

const state = vi.hoisted(() => ({
  data: {
    tuteeSessionExcuseCutoffDays: 1,
    tuteeSessionExcuseCutoffTimeEnabled: true,
    tuteeSessionExcuseCutoffMinutes: 22 * 60,
    meetingExcuseCutoffMinutes: 45,
    sessionResponseWindowHours: 24,
    cardAppealWindowSchoolDays: 5,
    subjectDropCooldownDays: 14,
    optOutCooldownDays: 7,
    signupVerificationWindowDays: 7,
    tuteeExcusedAbsencesPerRedCard: 3,
    version: 3,
    canEdit: true,
    canApply: true,
  },
  queryError: null as { message: string; data?: { code?: string } } | null,
  isFetching: false,
  mutationPending: false,
  mutationError: null as {
    message: string;
    data?: { code?: string; approvalId?: string };
  } | null,
  mutationReset: vi.fn(),
  mutate: vi.fn(),
  onSuccess: undefined as
    | ((updated: VersionedProgramTimingSettings) => Promise<void> | void)
    | undefined,
  refetch: vi.fn().mockResolvedValue({ isSuccess: true }),
  invalidate: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      program: {
        timingSettings: {
          invalidate: state.invalidate,
        },
      },
    }),
    program: {
      timingSettings: {
        useQuery: () => ({
          data: state.data,
          error: state.queryError,
          isSuccess: state.queryError === null,
          isFetching: state.isFetching,
          refetch: state.refetch,
        }),
      },
      setTimingSettings: {
        useMutation: (opts?: {
          onSuccess?: (
            updated: VersionedProgramTimingSettings,
          ) => Promise<void> | void;
        }) => {
          state.onSuccess = opts?.onSuccess;
          return {
            mutate: (input: SetProgramTimingSettingsInput) => {
              state.mutate(input);
            },
            isPending: state.mutationPending,
            error: state.mutationError,
            reset: state.mutationReset,
          };
        },
      },
    },
  },
}));

function renderSettings(locale: "en" | "zh" = "en", withViewport = false) {
  const messages = locale === "zh" ? zh : en;
  const ui = () => (
    <NextIntlClientProvider locale={locale} messages={messages}>
      {withViewport ? <NotificationViewport /> : null}
      <ProgramWriteAdmissionProvider allowed>
        <ProgramTimingSettings />
      </ProgramWriteAdmissionProvider>
    </NextIntlClientProvider>
  );
  const view = render(ui());
  return {
    ...view,
    rerenderSettings: () => view.rerender(ui()),
  };
}

describe("ProgramTimingSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.data = {
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      version: 3,
      canEdit: true,
      canApply: true,
    };
    state.queryError = null;
    state.isFetching = false;
    state.mutationPending = false;
    state.mutationError = null;
    state.refetch.mockResolvedValue({ isSuccess: true });
    state.invalidate.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it("defaults to 1 day before at 22:00, wires aria-describedby on Switch, and saves edited cutoff time", () => {
    renderSettings();

    const daysInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.tuteeSessionExcuseCutoffDays.label,
    );
    const timeToggle = screen.getByRole<HTMLButtonElement>("switch", {
      name: en.programTiming.fields.tuteeSessionExcuseCutoffTime.toggleLabel,
    });
    const timeInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.tuteeSessionExcuseCutoffTime.label,
    );

    expect(daysInput.value).toBe("1");
    expect(timeToggle.getAttribute("aria-checked")).toBe("true");
    expect(timeToggle.getAttribute("aria-describedby")).toBeTruthy();
    expect(timeInput.value).toBe("22:00");

    fireEvent.change(timeInput, { target: { value: "21:30" } });
    fireEvent.click(
      screen.getByRole("button", { name: en.programTiming.save }),
    );
    expect(state.mutate).toHaveBeenCalledWith({
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      tuteeSessionExcuseCutoffMinutes: 21 * 60 + 30,
      expectedVersion: 3,
    });
  });

  it("does not leak an unsaved cutoff time draft when toggling cutoff time OFF", () => {
    renderSettings();

    const timeToggle = screen.getByRole<HTMLButtonElement>("switch", {
      name: en.programTiming.fields.tuteeSessionExcuseCutoffTime.toggleLabel,
    });
    const timeInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.tuteeSessionExcuseCutoffTime.label,
    );

    // Edit time while ON, then toggle OFF without saving — saved 22:00 must be preserved.
    fireEvent.change(timeInput, { target: { value: "21:30" } });
    fireEvent.click(timeToggle);
    expect(timeToggle.getAttribute("aria-checked")).toBe("false");
    expect(
      screen.queryByLabelText(
        en.programTiming.fields.tuteeSessionExcuseCutoffTime.label,
      ),
    ).toBeNull();
    expect(
      screen.getByText(
        en.programTiming.fields.tuteeSessionExcuseCutoffTime.helpDisabled,
      ),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: en.programTiming.save }),
    );
    expect(state.mutate).toHaveBeenCalledWith({
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      tuteeSessionExcuseCutoffTimeEnabled: false,
      tuteeSessionExcuseCutoffMinutes: 22 * 60,
      expectedVersion: 3,
    });
  });

  it("validates invalid time when enabled and clears the error when toggled OFF", () => {
    renderSettings();

    const timeToggle = screen.getByRole<HTMLButtonElement>("switch", {
      name: en.programTiming.fields.tuteeSessionExcuseCutoffTime.toggleLabel,
    });
    const timeInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.tuteeSessionExcuseCutoffTime.label,
    );

    fireEvent.change(timeInput, { target: { value: "" } });
    fireEvent.click(
      screen.getByRole("button", { name: en.programTiming.save }),
    );
    expect(state.mutate).not.toHaveBeenCalled();
    expect(screen.getByText(en.programTiming.timeError)).toBeTruthy();
    expect(timeInput.getAttribute("aria-invalid")).toBe("true");

    // Turning the cutoff time toggle OFF clears the error and allows saving cleanly.
    fireEvent.click(timeToggle);
    expect(screen.queryByText(en.programTiming.timeError)).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: en.programTiming.save }),
    );
    expect(state.mutate).toHaveBeenCalledWith({
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      tuteeSessionExcuseCutoffTimeEnabled: false,
      tuteeSessionExcuseCutoffMinutes: 22 * 60,
      expectedVersion: 3,
    });
  });

  it("disables the cutoff time switch at 0 days and avoids phantom dirty state when returning to 0", () => {
    state.data = {
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      tuteeSessionExcuseCutoffDays: 0,
      tuteeSessionExcuseCutoffTimeEnabled: true,
      tuteeSessionExcuseCutoffMinutes: 22 * 60,
      version: 4,
      canEdit: true,
      canApply: true,
    };
    renderSettings();

    const daysInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.tuteeSessionExcuseCutoffDays.label,
    );
    const timeToggle = screen.getByRole<HTMLButtonElement>("switch", {
      name: en.programTiming.fields.tuteeSessionExcuseCutoffTime.toggleLabel,
    });
    const saveButton = screen.getByRole<HTMLButtonElement>("button", {
      name: en.programTiming.save,
    });

    expect(timeToggle.disabled).toBe(true);
    expect(saveButton.disabled).toBe(true);
    expect(
      screen.getByText(
        en.programTiming.fields.tuteeSessionExcuseCutoffTime.helpZeroDays,
      ),
    ).toBeTruthy();

    // Temporarily set days=1, edit time and toggle, then return days=0 -> Save must return to disabled.
    fireEvent.change(daysInput, { target: { value: "1" } });
    const timeInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.tuteeSessionExcuseCutoffTime.label,
    );
    fireEvent.change(timeInput, { target: { value: "20:00" } });
    fireEvent.click(timeToggle);
    fireEvent.change(daysInput, { target: { value: "0" } });

    expect(timeToggle.disabled).toBe(true);
    expect(saveButton.disabled).toBe(true);
  });

  it("respects read-only and coordinator approval-request modes", () => {
    state.data = {
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      version: 3,
      canEdit: false,
      canApply: false,
    };
    const { unmount } = renderSettings();
    expect(
      screen.getByRole<HTMLButtonElement>("switch", {
        name: en.programTiming.fields.tuteeSessionExcuseCutoffTime.toggleLabel,
      }).disabled,
    ).toBe(true);
    expect(screen.getByText(en.programTiming.readOnly)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: en.programTiming.save }),
    ).toBeNull();
    unmount();

    state.data = {
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      version: 3,
      canEdit: true,
      canApply: false,
    };
    renderSettings();
    expect(screen.getByText(en.approvals.sensitiveHelp)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: en.approvals.requestAdmin }),
    ).toBeTruthy();
  });

  it("adopts newer settings versions when clean and idle and sends the updated expectedVersion on save", () => {
    const { rerenderSettings } = renderSettings();

    const timeInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.tuteeSessionExcuseCutoffTime.label,
    );
    const meetingInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.meetingExcuseCutoffMinutes.label,
    );
    const saveButton = screen.getByRole<HTMLButtonElement>("button", {
      name: en.programTiming.save,
    });

    expect(timeInput.value).toBe("22:00");
    expect(meetingInput.value).toBe("45");
    expect(saveButton.disabled).toBe(true);

    // Background refetch delivers a newer version while the editor is clean and idle.
    state.data = {
      ...state.data,
      tuteeSessionExcuseCutoffMinutes: 21 * 60 + 30,
      meetingExcuseCutoffMinutes: 30,
      version: 4,
    };
    rerenderSettings();

    expect(timeInput.value).toBe("21:30");
    expect(meetingInput.value).toBe("30");
    expect(saveButton.disabled).toBe(true);

    // Editing after clean adoption submits the updated expectedVersion (4), avoiding a spurious CONFLICT.
    fireEvent.change(meetingInput, { target: { value: "60" } });
    fireEvent.click(saveButton);
    expect(state.mutate).toHaveBeenCalledWith({
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      tuteeSessionExcuseCutoffMinutes: 21 * 60 + 30,
      meetingExcuseCutoffMinutes: 60,
      expectedVersion: 4,
    });
  });

  it("updates read-only views on newer versions and never downgrades to an older version after save", async () => {
    state.data = {
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      version: 3,
      canEdit: false,
      canApply: false,
    };
    const { rerenderSettings, unmount } = renderSettings();
    const readOnlyMeetingInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.meetingExcuseCutoffMinutes.label,
    );
    expect(readOnlyMeetingInput.value).toBe("45");

    state.data = {
      ...state.data,
      meetingExcuseCutoffMinutes: 30,
      version: 4,
    };
    rerenderSettings();
    expect(readOnlyMeetingInput.value).toBe("30");
    unmount();

    // Editable mode: after saving version 4, a stale prop at version 3 must not downgrade state.
    state.data = {
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      version: 3,
      canEdit: true,
      canApply: true,
    };
    const editable = renderSettings();
    const meetingInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.meetingExcuseCutoffMinutes.label,
    );
    fireEvent.change(meetingInput, { target: { value: "60" } });
    fireEvent.click(
      screen.getByRole("button", { name: en.programTiming.save }),
    );
    await act(async () => {
      await state.onSuccess?.({
        ...DEFAULT_PROGRAM_TIMING_SETTINGS,
        meetingExcuseCutoffMinutes: 60,
        version: 4,
      });
    });

    // Parent still passes stale version 3 before refetch settles.
    editable.rerenderSettings();
    expect(meetingInput.value).toBe("60");

    // Subsequent edit must still send expectedVersion 4, not downgraded 3.
    state.mutate.mockClear();
    fireEvent.change(meetingInput, { target: { value: "75" } });
    fireEvent.click(
      screen.getByRole("button", { name: en.programTiming.save }),
    );
    expect(state.mutate).toHaveBeenCalledWith({
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      meetingExcuseCutoffMinutes: 75,
      expectedVersion: 4,
    });
  });

  it("does not overwrite dirty drafts or adopt a newer expectedVersion on background refetch", () => {
    const { rerenderSettings } = renderSettings();
    const meetingInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.meetingExcuseCutoffMinutes.label,
    );
    const timeInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.tuteeSessionExcuseCutoffTime.label,
    );

    fireEvent.change(meetingInput, { target: { value: "60" } });

    state.data = {
      ...state.data,
      tuteeSessionExcuseCutoffMinutes: 21 * 60,
      meetingExcuseCutoffMinutes: 30,
      version: 4,
    };
    rerenderSettings();

    expect(meetingInput.value).toBe("60");
    expect(timeInput.value).toBe("22:00");

    fireEvent.click(
      screen.getByRole("button", { name: en.programTiming.save }),
    );
    expect(state.mutate).toHaveBeenCalledWith({
      ...DEFAULT_PROGRAM_TIMING_SETTINGS,
      meetingExcuseCutoffMinutes: 60,
      expectedVersion: 3,
    });
  });

  it("does not overwrite state during active CONFLICT, queued-approval, pending, readFailed, reloading, refreshing, or refreshFailed states", async () => {
    const { rerenderSettings } = renderSettings();
    const meetingInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.meetingExcuseCutoffMinutes.label,
    );

    // 1) Active CONFLICT error on mutation
    state.mutationError = {
      message: "Time interval settings changed. Reload and try again.",
      data: { code: "CONFLICT" },
    };
    state.data = {
      ...state.data,
      meetingExcuseCutoffMinutes: 30,
      version: 4,
    };
    rerenderSettings();
    expect(meetingInput.value).toBe("45");

    // 2) Active queued approval error
    state.mutationError = {
      message: "Approval required",
      data: { approvalId: "approval-1" },
    };
    rerenderSettings();
    expect(meetingInput.value).toBe("45");

    // 3) Pending save mutation
    state.mutationError = null;
    state.mutationPending = true;
    rerenderSettings();
    expect(meetingInput.value).toBe("45");

    // 4) Background read failure (readFailed)
    state.mutationPending = false;
    state.queryError = { message: "Network offline" };
    rerenderSettings();
    expect(meetingInput.value).toBe("45");

    // 5) Reload in flight
    state.queryError = null;
    let resolveReload!: (value: { isSuccess: boolean }) => void;
    state.refetch.mockImplementationOnce(
      () =>
        new Promise<{ isSuccess: boolean }>((resolve) => {
          resolveReload = resolve;
        }),
    );
    // Keep version equal before starting reload so reload itself is what blocks adoption.
    state.data = {
      ...state.data,
      meetingExcuseCutoffMinutes: 45,
      version: 3,
    };
    rerenderSettings();
    fireEvent.click(
      screen.getByRole("button", { name: en.profilePolicy.reload }),
    );
    state.data = {
      ...state.data,
      meetingExcuseCutoffMinutes: 30,
      version: 4,
    };
    rerenderSettings();
    expect(meetingInput.value).toBe("45");
    await act(async () => {
      resolveReload({ isSuccess: false });
    });
    // Reload failed (did not remount); now idle and clean so newer version adopts cleanly.
    rerenderSettings();
    expect(meetingInput.value).toBe("30");

    // 6) Post-save refresh in flight and then refreshFailed
    let rejectInvalidate!: (reason?: unknown) => void;
    state.invalidate.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectInvalidate = reject;
        }),
    );
    let savePromise!: Promise<void> | void;
    act(() => {
      savePromise = state.onSuccess?.({
        ...DEFAULT_PROGRAM_TIMING_SETTINGS,
        meetingExcuseCutoffMinutes: 60,
        version: 5,
      });
    });

    // Newer version arrives while post-save refresh is still running.
    state.data = {
      ...state.data,
      meetingExcuseCutoffMinutes: 90,
      version: 6,
    };
    rerenderSettings();
    expect(meetingInput.value).toBe("60");

    // Post-save refresh fails -> refreshFailed blocks silent adoption until Retry succeeds.
    await act(async () => {
      rejectInvalidate(new Error("refresh failed"));
      await savePromise;
    });
    rerenderSettings();
    expect(meetingInput.value).toBe("60");
    const retryButton = screen.getByRole("button", {
      name: en.uiPatterns.retry,
    });
    expect(retryButton).toBeTruthy();

    // Retry succeeds -> refreshFailed clears and clean editor adopts version 6.
    state.invalidate.mockResolvedValueOnce(undefined);
    await act(async () => {
      fireEvent.click(retryButton);
    });
    rerenderSettings();
    expect(meetingInput.value).toBe("90");
  });

  it("clears stale validation state when adopting a newer server version", () => {
    const { rerenderSettings } = renderSettings();
    const meetingInput = screen.getByLabelText<HTMLInputElement>(
      en.programTiming.fields.meetingExcuseCutoffMinutes.label,
    );

    fireEvent.change(meetingInput, { target: { value: "" } });
    fireEvent.click(
      screen.getByRole("button", { name: en.programTiming.save }),
    );
    expect(meetingInput.getAttribute("aria-invalid")).toBe("true");

    // Revert back to saved baseline (clean, but attempted=true), then receive newer version.
    fireEvent.change(meetingInput, { target: { value: "45" } });
    state.data = {
      ...state.data,
      meetingExcuseCutoffMinutes: 30,
      version: 4,
    };
    rerenderSettings();

    expect(meetingInput.value).toBe("30");
    // Clearing again should not immediately flag invalid before a new submit attempt.
    fireEvent.change(meetingInput, { target: { value: "" } });
    expect(meetingInput.getAttribute("aria-invalid")).toBeNull();
  });

  it("renders queued approvals and save errors in-card without emitting duplicate StatusToasts and localizes errors in zh (#1431, #1435)", () => {
    state.mutationError = {
      message: "Approval required",
      data: { approvalId: "approval-timing-1" },
    };
    const { rerenderSettings } = renderSettings("zh", true);

    const toastStack = document.querySelector("[data-toast-stack]")!;
    expect(toastStack.querySelectorAll("[data-toast-tone]").length).toBe(0);
    expect(screen.getByText(zh.approvals.queuedBody)).toBeTruthy();
    const link = screen.getByRole<HTMLAnchorElement>("link", {
      name: zh.approvals.viewRequest,
    });
    expect(link.getAttribute("href")).toBe(
      "/admin/approvals?request=approval-timing-1",
    );

    // Ordinary cataloged mutation error renders localized inline notice with zero StatusToast.
    const conflictMsg = "Time interval settings changed. Reload and try again.";
    state.mutationError = {
      message: conflictMsg,
      data: { code: "CONFLICT" },
    };
    rerenderSettings();
    expect(toastStack.querySelectorAll("[data-toast-tone]").length).toBe(0);
    expect(screen.getByRole("alert").textContent).toContain(
      localizeAccountError(conflictMsg, "zh"),
    );
    expect(screen.getByRole("alert").textContent).not.toContain(conflictMsg);

    // Background query error localizes raw tRPC code without hiding the retained editor.
    state.mutationError = null;
    state.queryError = {
      message: "INTERNAL_SERVER_ERROR",
      data: { code: "INTERNAL_SERVER_ERROR" },
    };
    rerenderSettings();
    expect(screen.getByRole("alert").textContent).toContain(
      localizeAccountError("INTERNAL_SERVER_ERROR", "zh"),
    );
    expect(screen.getByRole("alert").textContent).not.toContain(
      "INTERNAL_SERVER_ERROR",
    );

    // Authoritative denial localizes FORBIDDEN on StatePanel(kind="denied").
    state.queryError = { message: "FORBIDDEN", data: { code: "FORBIDDEN" } };
    rerenderSettings();
    expect(screen.getByRole("status").textContent).toContain(
      localizeAccountError("FORBIDDEN", "zh"),
    );
    expect(screen.getByRole("status").textContent).not.toContain("FORBIDDEN");

    // Initial load error with unmapped English string falls back to localized recovery copy.
    cleanup();
    state.data = undefined as unknown as typeof state.data;
    state.queryError = { message: "Raw transport outage" };
    renderSettings("zh", true);
    expect(screen.getByRole("alert").textContent).toContain(
      zh.errorRecovery.generic,
    );
    expect(screen.getByRole("alert").textContent).not.toContain(
      "Raw transport outage",
    );
  });
});
