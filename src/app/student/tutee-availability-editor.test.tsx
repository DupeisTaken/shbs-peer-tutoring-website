// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import {
  TuteeAvailabilityDialog,
  TuteeScheduleAvailability,
} from "./tutee-availability-editor";

const mocks = vi.hoisted(() => ({
  signupOptions: vi.fn(),
  mine: vi.fn(),
  editAvailability: vi.fn(),
  resetSave: vi.fn(),
  invalidateMine: vi.fn(),
  invalidateSignupOptions: vi.fn(),
  saveError: null as null | { message: string; data?: { code?: string } },
  saveSuccess: false,
  nextVersion: 2,
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      studentWorkflow: {
        mine: { invalidate: mocks.invalidateMine },
      },
      tutee: {
        signupOptions: { invalidate: mocks.invalidateSignupOptions },
      },
    }),
    tutee: {
      signupOptions: { useQuery: mocks.signupOptions },
    },
    studentWorkflow: {
      mine: { useQuery: mocks.mine },
      editAvailability: {
        useMutation: (opts?: {
          onSuccess?: (
            result: { ok: true; currentVersion: number },
            variables: { id: string; slotIds: string[]; expectedVersion: number },
          ) => Promise<void>;
          onError?: (error: {
            message: string;
            data?: { code?: string };
          }) => void;
          onSettled?: () => void;
        }) => ({
          mutate: (input: {
            id: string;
            slotIds: string[];
            expectedVersion: number;
          }) => {
            mocks.editAvailability(input);
            if (mocks.saveError) {
              opts?.onError?.(mocks.saveError);
              opts?.onSettled?.();
              return;
            }
            mocks.saveSuccess = true;
            void opts
              ?.onSuccess?.(
                { ok: true, currentVersion: mocks.nextVersion },
                input,
              )
              .finally(() => opts?.onSettled?.());
          },
          reset: () => {
            mocks.saveError = null;
            mocks.saveSuccess = false;
            mocks.resetSave();
          },
          isPending: false,
          isSuccess: mocks.saveSuccess,
          error: mocks.saveError,
        }),
      },
    },
  },
}));

function wrap(ui: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      {ui}
    </NextIntlClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.saveError = null;
  mocks.saveSuccess = false;
  mocks.nextVersion = 2;
  mocks.invalidateMine.mockResolvedValue(undefined);
  mocks.invalidateSignupOptions.mockResolvedValue(undefined);
  mocks.signupOptions.mockReturnValue({
    data: {
      slots: [
        {
          id: "slot-mon",
          label: "Mon block A",
          dayOfWeek: 1,
          startMin: 930,
          endMin: 990,
        },
        {
          id: "slot-wed",
          label: "Wed block A",
          dayOfWeek: 3,
          startMin: 960,
          endMin: 1020,
        },
      ],
    },
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  });
});

afterEach(cleanup);

describe("TuteeAvailabilityDialog", () => {
  it("toggles active slots and saves through studentWorkflow.editAvailability with expectedVersion", async () => {
    render(
      wrap(
        <TuteeAvailabilityDialog
          requestId="req-1"
          requestContext="Mathematics"
          initialSlotIds={["slot-mon"]}
          currentVersion={1}
          onClose={vi.fn()}
        />,
      ),
    );

    const monButton = screen.getByRole("button", { name: /Mon block A/ });
    const wedButton = screen.getByRole("button", { name: /Wed block A/ });
    expect(monButton.getAttribute("aria-pressed")).toBe("true");
    expect(wedButton.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(wedButton);
    expect(wedButton.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(
      screen.getByRole("button", { name: en.tuteePortal.availability.save }),
    );

    expect(mocks.editAvailability).toHaveBeenCalledWith({
      id: "req-1",
      slotIds: ["slot-mon", "slot-wed"],
      expectedVersion: 1,
    });
    await waitFor(() => {
      expect(mocks.invalidateMine).toHaveBeenCalledTimes(1);
      expect(mocks.invalidateSignupOptions).toHaveBeenCalledTimes(1);
    });
  });

  it("prevents saving when all slots are deselected", () => {
    render(
      wrap(
        <TuteeAvailabilityDialog
          requestId="req-1"
          initialSlotIds={["slot-mon"]}
          currentVersion={1}
          onClose={vi.fn()}
        />,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: /Mon block A/ }));
    const saveButton = screen.getByRole<HTMLButtonElement>("button", {
      name: en.tuteePortal.availability.save,
    });
    expect(saveButton.disabled).toBe(true);
    expect(
      screen.getByText(en.tuteePortal.availability.selectAtLeastOne),
    ).toBeTruthy();
  });

  it("keeps newly saved checkboxes checked while staying open and uses the updated version for a follow-up save (#1218)", async () => {
    const view = render(
      wrap(
        <TuteeAvailabilityDialog
          requestId="req-1"
          initialSlotIds={["slot-mon"]}
          currentVersion={1}
          onClose={vi.fn()}
        />,
      ),
    );

    const wedButton = () => screen.getByRole("button", { name: /Wed block A/ });
    const monButton = () => screen.getByRole("button", { name: /Mon block A/ });
    fireEvent.click(wedButton());
    expect(wedButton().getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(
      screen.getByRole("button", { name: en.tuteePortal.availability.save }),
    );
    await waitFor(() => {
      expect(mocks.invalidateMine).toHaveBeenCalledTimes(1);
    });

    // Even before parent props catch up, checkboxes stay on the saved selection (no snap-back!).
    expect(monButton().getAttribute("aria-pressed")).toBe("true");
    expect(wedButton().getAttribute("aria-pressed")).toBe("true");

    // A follow-up edit inside the same open dialog sends expectedVersion: 2.
    mocks.nextVersion = 3;
    fireEvent.click(monButton());
    fireEvent.click(
      screen.getByRole("button", { name: en.tuteePortal.availability.save }),
    );
    expect(mocks.editAvailability).toHaveBeenLastCalledWith({
      id: "req-1",
      slotIds: ["slot-wed"],
      expectedVersion: 2,
    });
    await waitFor(() => {
      expect(mocks.invalidateMine).toHaveBeenCalledTimes(2);
    });
    expect(monButton().getAttribute("aria-pressed")).toBe("false");
    expect(wedButton().getAttribute("aria-pressed")).toBe("true");
    view.unmount();
  });

  it("offers CONFLICT reload recovery and conceals on session access denial (#1218)", async () => {
    const view = render(
      wrap(
        <TuteeAvailabilityDialog
          requestId="req-1"
          initialSlotIds={["slot-mon"]}
          currentVersion={1}
          onClose={vi.fn()}
        />,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: /Wed block A/ }));
    mocks.saveError = {
      message: "This changed since you loaded it — refresh and try again.",
      data: { code: "CONFLICT" },
    };
    fireEvent.click(
      screen.getByRole("button", { name: en.tuteePortal.availability.save }),
    );
    // Rerender to reflect error state from mutation.
    view.rerender(
      wrap(
        <TuteeAvailabilityDialog
          requestId="req-1"
          initialSlotIds={["slot-mon"]}
          currentVersion={1}
          onClose={vi.fn()}
        />,
      ),
    );

    const reloadButton = screen.getByRole("button", {
      name: en.signupEditing.reload,
    });
    expect(reloadButton).toBeTruthy();

    fireEvent.click(reloadButton);
    await waitFor(() => {
      expect(mocks.resetSave).toHaveBeenCalled();
    });

    // Access denial on options conceals slot controls behind StatePanel.
    mocks.signupOptions.mockReturnValue({
      data: undefined,
      error: { message: "Forbidden", data: { code: "FORBIDDEN" } },
      isFetching: false,
      isSuccess: false,
      refetch: vi.fn(),
    });
    view.rerender(
      wrap(
        <TuteeAvailabilityDialog
          requestId="req-1"
          initialSlotIds={["slot-mon"]}
          currentVersion={2}
          onClose={vi.fn()}
        />,
      ),
    );
    expect(
      screen.getByText(en.participantRecovery.accessDenied),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Mon block A/ })).toBeNull();
  });
});

describe("TuteeScheduleAvailability", () => {
  it("renders open request availability on the schedule tab and opens the focused editor", () => {
    mocks.mine.mockReturnValue({
      data: [
        {
          id: "req-1",
          state: "OPEN",
          currentVersion: 3,
          subjects: [{ id: "math", name: "Mathematics" }],
          slots: [
            {
              id: "slot-mon",
              label: "Mon block A",
              dayOfWeek: 1,
              startMin: 930,
              endMin: 990,
            },
          ],
        },
      ],
      error: null,
      isFetching: false,
      isSuccess: true,
    });

    render(wrap(<TuteeScheduleAvailability />));
    expect(screen.getByText(en.tuteePortal.availability.title)).toBeTruthy();
    expect(screen.getByText(/15:30–16:30/)).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: new RegExp(en.tuteePortal.availability.edit),
      }),
    );
    expect(screen.getByRole("button", { name: /Wed block A/ })).toBeTruthy();
  });

  it("requires at least 2 slots when an open request has 2 active subjects, and only 1 when the second subject is dropped", () => {
    mocks.mine.mockReturnValue({
      data: [
        {
          id: "req-2",
          state: "OPEN",
          currentVersion: 4,
          subjects: [
            { id: "math", name: "Mathematics" },
            { id: "phys", name: "Physics" },
          ],
          droppedSubjects: [],
          slots: [
            {
              id: "slot-mon",
              label: "Mon block A",
              dayOfWeek: 1,
              startMin: 930,
              endMin: 990,
            },
            {
              id: "slot-wed",
              label: "Wed block A",
              dayOfWeek: 3,
              startMin: 960,
              endMin: 1020,
            },
          ],
        },
      ],
      error: null,
      isFetching: false,
      isSuccess: true,
    });

    const view = render(wrap(<TuteeScheduleAvailability />));
    fireEvent.click(
      screen.getByRole("button", {
        name: new RegExp(en.tuteePortal.availability.edit),
      }),
    );

    const saveButton = screen.getByRole<HTMLButtonElement>("button", {
      name: en.tuteePortal.availability.save,
    });
    expect(saveButton.disabled).toBe(false);

    // Deselecting down to 1 slot must disable Save and display the 2-slot alert.
    fireEvent.click(screen.getByRole("button", { name: /Wed block A/ }));
    expect(saveButton.disabled).toBe(true);
    expect(
      screen.getByText(
        "Choose at least 2 active time slots for your 2 active subjects.",
      ),
    ).toBeTruthy();

    // Re-selecting the second slot re-enables Save.
    fireEvent.click(screen.getByRole("button", { name: /Wed block A/ }));
    expect(saveButton.disabled).toBe(false);
    view.unmount();

    // When Physics is dropped, 1 active subject requires only 1 slot.
    mocks.mine.mockReturnValue({
      data: [
        {
          id: "req-3",
          state: "OPEN",
          currentVersion: 5,
          subjects: [
            { id: "math", name: "Mathematics" },
            { id: "phys", name: "Physics" },
          ],
          droppedSubjects: [{ subjectId: "phys" }],
          slots: [
            {
              id: "slot-mon",
              label: "Mon block A",
              dayOfWeek: 1,
              startMin: 930,
              endMin: 990,
            },
          ],
        },
      ],
      error: null,
      isFetching: false,
      isSuccess: true,
    });

    render(wrap(<TuteeScheduleAvailability />));
    fireEvent.click(
      screen.getByRole("button", {
        name: new RegExp(en.tuteePortal.availability.edit),
      }),
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.tuteePortal.availability.save,
      }).disabled,
    ).toBe(false);
  });

  it("allows saving 1 slot for 2 active subjects when tutee availability is configured as optional", () => {
    mocks.signupOptions.mockReturnValue({
      data: {
        slots: [
          {
            id: "slot-mon",
            label: "Mon block A",
            dayOfWeek: 1,
            startMin: 930,
            endMin: 990,
          },
          {
            id: "slot-wed",
            label: "Wed block A",
            dayOfWeek: 3,
            startMin: 960,
            endMin: 1020,
          },
        ],
        fields: {
          availability: "optional",
        },
      },
      error: null,
      isFetching: false,
      refetch: vi.fn(),
    });

    render(
      wrap(
        <TuteeAvailabilityDialog
          requestId="req-opt"
          initialSlotIds={["slot-mon"]}
          currentVersion={1}
          requiredSlotCount={2}
          onClose={vi.fn()}
        />,
      ),
    );

    expect(
      screen.queryByText(
        "Choose at least 2 active time slots for your 2 active subjects.",
      ),
    ).toBeNull();
    const saveButton = screen.getByRole<HTMLButtonElement>("button", {
      name: en.tuteePortal.availability.save,
    });
    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);
    expect(mocks.editAvailability).toHaveBeenCalledWith({
      id: "req-opt",
      slotIds: ["slot-mon"],
      expectedVersion: 1,
    });
  });
});
