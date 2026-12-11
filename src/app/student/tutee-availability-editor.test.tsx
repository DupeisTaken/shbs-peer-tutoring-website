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
  invalidateMine: vi.fn(),
  invalidateSignupOptions: vi.fn(),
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
          onSuccess?: (result: {
            ok: true;
            currentVersion: number;
          }) => Promise<void>;
          onSettled?: () => void;
        }) => ({
          mutate: (input: unknown) => {
            mocks.editAvailability(input);
            void opts
              ?.onSuccess?.({ ok: true, currentVersion: 2 })
              .finally(() => opts?.onSettled?.());
          },
          reset: vi.fn(),
          isPending: false,
          isSuccess: false,
          error: null,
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
});
