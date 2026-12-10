// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS,
  WorkspacePanelVisibilityProvider,
  useSchedulePollSync,
} from "./use-schedule-poll-sync";

const mocks = vi.hoisted(() => ({
  data: undefined as
    | {
        agenda: string;
        calendar: string;
        interviews?: string;
        meetings?: string;
      }
    | undefined,
  pollCall: vi.fn(),
  refetch: vi.fn(),
  invalidateAgenda: vi.fn(),
  invalidateHistory: vi.fn(),
  invalidateCalendar: vi.fn(),
  invalidateInterviews: vi.fn(),
  invalidateMeetings: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      sessionPlanning: {
        agenda: { invalidate: mocks.invalidateAgenda },
        history: { invalidate: mocks.invalidateHistory },
      },
      program: {
        schoolCalendar: { invalidate: mocks.invalidateCalendar },
      },
      personalSchedule: {
        interviews: { invalidate: mocks.invalidateInterviews },
        meetings: { invalidate: mocks.invalidateMeetings },
      },
    }),
    sessionPlanning: {
      pollFingerprint: {
        useQuery: (input: unknown, options: unknown) => {
          mocks.pollCall(input, options);
          return {
            data: mocks.data,
            refetch: mocks.refetch,
          };
        },
      },
    },
  },
}));

function Harness(props: Parameters<typeof useSchedulePollSync>[0]) {
  useSchedulePollSync(props);
  return null;
}

describe("useSchedulePollSync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.data = undefined;
  });

  afterEach(() => {
    cleanup();
  });

  it("polls fingerprint at 60s without background polling and invalidates only changed buckets", () => {
    mocks.data = {
      agenda: "a1",
      calendar: "c1",
      interviews: "i1",
      meetings: "m1",
    };

    const { rerender } = render(
      <Harness
        role="tutor"
        includeRecurringSchedule
        includeInterviews
        includeMeetings
      />,
    );

    expect(mocks.pollCall).toHaveBeenLastCalledWith(
      {
        role: "tutor",
        includeRecurringSchedule: true,
        includeInterviews: true,
        includeMeetings: true,
      },
      {
        enabled: true,
        refetchInterval: SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS,
        refetchIntervalInBackground: false,
        staleTime: 0,
      },
    );
    // Initial fingerprint baseline triggers zero invalidations.
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();
    expect(mocks.invalidateCalendar).not.toHaveBeenCalled();
    expect(mocks.invalidateInterviews).not.toHaveBeenCalled();
    expect(mocks.invalidateMeetings).not.toHaveBeenCalled();

    // Unchanged fingerprint triggers zero invalidations.
    mocks.data = {
      agenda: "a1",
      calendar: "c1",
      interviews: "i1",
      meetings: "m1",
    };
    rerender(
      <Harness
        role="tutor"
        includeRecurringSchedule
        includeInterviews
        includeMeetings
      />,
    );
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();
    expect(mocks.invalidateCalendar).not.toHaveBeenCalled();
    expect(mocks.invalidateInterviews).not.toHaveBeenCalled();
    expect(mocks.invalidateMeetings).not.toHaveBeenCalled();

    // Only calendar changed -> only schoolCalendar invalidates.
    mocks.data = {
      agenda: "a1",
      calendar: "c2",
      interviews: "i1",
      meetings: "m1",
    };
    rerender(
      <Harness
        role="tutor"
        includeRecurringSchedule
        includeInterviews
        includeMeetings
      />,
    );
    expect(mocks.invalidateCalendar).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();
    expect(mocks.invalidateInterviews).not.toHaveBeenCalled();
    expect(mocks.invalidateMeetings).not.toHaveBeenCalled();

    // Only meetings changed -> only meetings invalidates.
    mocks.data = {
      agenda: "a1",
      calendar: "c2",
      interviews: "i1",
      meetings: "m2",
    };
    rerender(
      <Harness
        role="tutor"
        includeRecurringSchedule
        includeInterviews
        includeMeetings
      />,
    );
    expect(mocks.invalidateMeetings).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateInterviews).not.toHaveBeenCalled();
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();
  });

  it("pauses polling when its workspace panel is hidden and refetches once on return", () => {
    mocks.data = { agenda: "a1", calendar: "c1" };

    const { rerender } = render(
      <WorkspacePanelVisibilityProvider visible={false}>
        <Harness role="tutee" />
      </WorkspacePanelVisibilityProvider>,
    );

    expect(mocks.pollCall).toHaveBeenLastCalledWith(
      { role: "tutee" },
      {
        enabled: false,
        refetchInterval: false,
        refetchIntervalInBackground: false,
        staleTime: 0,
      },
    );
    expect(mocks.refetch).not.toHaveBeenCalled();

    rerender(
      <WorkspacePanelVisibilityProvider visible={true}>
        <Harness role="tutee" />
      </WorkspacePanelVisibilityProvider>,
    );

    expect(mocks.pollCall).toHaveBeenLastCalledWith(
      { role: "tutee" },
      {
        enabled: true,
        refetchInterval: SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS,
        refetchIntervalInBackground: false,
        staleTime: 0,
      },
    );
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
  });

  it("never invalidates suppressed/denied buckets", () => {
    mocks.data = {
      agenda: "a1",
      calendar: "c1",
      interviews: "i1",
      meetings: "m1",
    };

    const { rerender } = render(
      <Harness
        role="tutor"
        includeInterviews
        includeMeetings
        suppressAgenda
        suppressInterviews
      />,
    );

    mocks.data = {
      agenda: "a2",
      calendar: "c1",
      interviews: "i2",
      meetings: "m2",
    };
    rerender(
      <Harness
        role="tutor"
        includeInterviews
        includeMeetings
        suppressAgenda
        suppressInterviews
      />,
    );

    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();
    expect(mocks.invalidateHistory).not.toHaveBeenCalled();
    expect(mocks.invalidateInterviews).not.toHaveBeenCalled();
    expect(mocks.invalidateMeetings).toHaveBeenCalledTimes(1);
  });
});
