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

describe("sse-hub coalescing, coarse public buckets, and wildcard passthrough", () => {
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

  it("coalesces internal Prisma models onto deduplicated coarse public buckets without leaking model names", () => {
    const { frames, release } = attachClient();
    const eightModels = [
      "sessionPlan",
      "pairing",
      "room",
      "timeSlot",
      "schoolCalendarDay",
      "tutorMeeting",
      "interviewVote",
      "approvalRequest",
      "schoolDeparture",
    ];
    for (const model of eightModels) {
      dispatchLocalNotify("shbs_schedule", model);
    }
    // Duplicate notifications for already-pending buckets stay deduplicated.
    dispatchLocalNotify("shbs_schedule", "sessionPlan");
    dispatchLocalNotify("shbs_schedule", "room");

    expect(frames).toHaveLength(0);
    vi.advanceTimersByTime(150);
    expect(frames).toEqual([
      "event: change\ndata: schedule,recurring,meetings,interviews,staff\n\n",
    ]);
    for (const rawModel of eightModels) {
      expect(frames[0]).not.toContain(rawModel);
    }
    release();
  });

  it("emits explicit '*' when '*' is dispatched and resets to coarse buckets afterward", () => {
    const { frames, release } = attachClient();
    dispatchLocalNotify("shbs_schedule", "tutorMeeting");
    dispatchLocalNotify("shbs_schedule", "*");
    vi.advanceTimersByTime(150);
    expect(frames).toEqual(["event: change\ndata: *\n\n"]);

    // Subsequent burst emits its coarse bucket cleanly again.
    dispatchLocalNotify("shbs_schedule", "tutorMeeting");
    vi.advanceTimersByTime(150);
    expect(frames).toEqual([
      "event: change\ndata: *\n\n",
      "event: change\ndata: meetings\n\n",
    ]);
    release();
  });

  it("routes shbs_user_events strictly to the target user with zero cross-user leakage", () => {
    const alice = attachClient("user-alice");
    const bob = attachClient("user-bob");

    dispatchLocalNotify("shbs_user_events", "user-alice:messages");
    dispatchLocalNotify("shbs_user_events", "user-alice:notifications");
    dispatchLocalNotify("shbs_user_events", "user-alice:messages");
    dispatchLocalNotify("shbs_user_events", "user-alice:unknown-topic");
    dispatchLocalNotify("shbs_user_events", "user-nobody:notifications");

    vi.advanceTimersByTime(150);
    expect(alice.frames).toEqual([
      "event: user-change\ndata: messages,notifications\n\n",
    ]);
    expect(bob.frames).toEqual([]);

    alice.release();
    bob.release();
  });
});
