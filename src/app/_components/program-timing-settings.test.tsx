/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import {
  DEFAULT_PROGRAM_TIMING_SETTINGS,
  type SetProgramTimingSettingsInput,
  type VersionedProgramTimingSettings,
} from "~/lib/program-timing";
import { ProgramWriteAdmissionProvider } from "./program-write-admission";
import { ProgramTimingSettings } from "./program-timing-settings";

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
    tuteeConsecutiveExcuseAlertThreshold: 4,
    version: 3,
    canEdit: true,
    canApply: true,
  },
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
          error: null,
          isSuccess: true,
          isFetching: false,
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
            isPending: false,
            error: null,
            reset: vi.fn(),
          };
        },
      },
    },
  },
}));

function renderSettings() {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProgramWriteAdmissionProvider allowed>
        <ProgramTimingSettings />
      </ProgramWriteAdmissionProvider>
    </NextIntlClientProvider>,
  );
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
});
