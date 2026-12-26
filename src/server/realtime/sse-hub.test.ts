import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dispatchLocalNotify,
  resetNotifyBusForTest,
} from "./notify-bus";
import {
  admitSseClient,
  resetSseHubForTest,
  type SseClientHandle,
} from "./sse-hub";

const decoder = new TextDecoder();

function attachClient(userId = "user-1") {
  const frames: string[] = [];
  const controller = new AbortController();
  const handle: SseClientHandle = {
    userId,
    controller,
    send: (frame) => {
      frames.push(decoder.decode(frame));
    },
    close: () => {
      controller.abort();
    },
  };
  const release = admitSseClient(handle);
  if (!release) throw new Error("Expected SSE client admission");
  return { frames, release };
}

describe("sse-hub coalescing and overflow wildcard", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetSseHubForTest();
    resetNotifyBusForTest();
  });

  afterEach(() => {
    resetSseHubForTest();
    resetNotifyBusForTest();
    vi.useRealTimers();
  });

  it("coalesces up to 8 distinct models into a comma-separated change frame (ignoring duplicates)", () => {
    const { frames, release } = attachClient();
    const eightModels = [
      "sessionPlan",
      "pairing",
      "room",
      "timeSlot",
      "schoolCalendarDay",
      "tutorMeeting",
      "interviewVote",
      "term",
    ];
    for (const model of eightModels) {
      dispatchLocalNotify("shbs_schedule", model);
    }
    // Duplicate notifications for already-pending models must NOT trigger overflow.
    dispatchLocalNotify("shbs_schedule", "sessionPlan");
    dispatchLocalNotify("shbs_schedule", "room");

    expect(frames).toHaveLength(0);
    vi.advanceTimersByTime(150);
    expect(frames).toEqual([`event: change\ndata: ${eightModels.join(",")}\n\n`]);
    release();
  });

  it("emits explicit '*' overflow token when >8 distinct models change in one 150ms burst and resets afterward", () => {
    const { frames, release } = attachClient();
    for (let i = 1; i <= 9; i++) {
      dispatchLocalNotify("shbs_schedule", `model${i}`);
    }
    vi.advanceTimersByTime(150);
    expect(frames).toEqual(["event: change\ndata: *\n\n"]);

    // Subsequent small burst emits its exact model list again.
    dispatchLocalNotify("shbs_schedule", "tutorMeeting");
    vi.advanceTimersByTime(150);
    expect(frames).toEqual([
      "event: change\ndata: *\n\n",
      "event: change\ndata: tutorMeeting\n\n",
    ]);
    release();
  });
});
