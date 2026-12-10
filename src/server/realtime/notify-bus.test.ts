import { afterEach, describe, expect, it, vi } from "vitest";
import { notificationsForModelMutation } from "./model-channels";
import {
  dispatchLocalNotify,
  isPgListenerConnected,
  publishPgNotifications,
  resetNotifyBusForTest,
  setPgListenerConnectedForTest,
  stopPgListener,
  subscribeNotifyChannel,
} from "./notify-bus";

afterEach(() => {
  resetNotifyBusForTest();
});

describe("realtime notify bus", () => {
  it("maps Prisma model write methods to exact channels and ignores read methods", () => {
    expect(notificationsForModelMutation("sessionPlanCohort", "findMany", [])).toEqual([]);
    expect(notificationsForModelMutation("sessionPlanCohort", "update", [])).toEqual([
      { channel: "shbs_schedule", payload: "sessionPlanCohort" },
      { channel: "shbs_workers", payload: "session_planning" },
      { channel: "shbs_workers", payload: "notifications" },
    ]);
    expect(
      notificationsForModelMutation("user", "update", [{ where: { id: "user-42" } }]),
    ).toEqual([
      { channel: "shbs_workers", payload: "scheduled_refresh" },
      { channel: "shbs_auth_revoke", payload: "user-42" },
    ]);
    expect(notificationsForModelMutation("user", "updateMany", [{}])).toEqual([
      { channel: "shbs_workers", payload: "scheduled_refresh" },
      { channel: "shbs_auth_revoke", payload: "*" },
    ]);
    expect(notificationsForModelMutation("messageOverride", "upsert", [])).toEqual([
      { channel: "shbs_i18n", payload: "override" },
    ]);
  });

  it("deduplicates entries and fans out locally across subscribers without throwing", async () => {
    const received: string[] = [];
    const unsub1 = subscribeNotifyChannel("shbs_workers", (payload) => {
      received.push(`a:${payload}`);
    });
    const unsub2 = subscribeNotifyChannel("shbs_workers", () => {
      throw new Error("subscriber failure must be isolated");
    });

    await publishPgNotifications({}, [
      { channel: "shbs_workers", payload: "notifications" },
      { channel: "shbs_workers", payload: "notifications" },
      { channel: "shbs_workers", payload: "school_hours" },
    ]);
    expect(received).toEqual(["a:notifications", "a:school_hours"]);

    unsub1();
    unsub2();
    dispatchLocalNotify("shbs_workers", "ignored");
    expect(received).toEqual(["a:notifications", "a:school_hours"]);
  });

  it("stops cleanly with zero timers when never started", async () => {
    vi.useFakeTimers();
    setPgListenerConnectedForTest(true);
    expect(isPgListenerConnected()).toBe(true);
    await stopPgListener();
    expect(isPgListenerConnected()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});
