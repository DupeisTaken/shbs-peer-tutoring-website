import { expect, it } from "vitest";
import {
  areAllScheduledCohortParticipantsExcused,
  computeSessionCalendarRevision,
  isParticipantEffectivelyExcused,
  MAX_ICS_SEQUENCE,
  renderSessionCalendar,
  type SessionCalendarEvent,
} from "./session-calendar";

const event = (overrides: Partial<SessionCalendarEvent> = {}): SessionCalendarEvent => ({
  uid: "commitment-opaque@shbs-session",
  revision: 1,
  startsAt: new Date("2026-11-02T04:00:00Z"),
  endsAt: new Date("2026-11-02T04:45:00Z"),
  updatedAt: new Date("2026-10-29T03:00:00Z"),
  cancelled: false,
  ...overrides,
});

it("moves one commitment with the same UID and newer sequence, preserving peers", () => {
  const peer = event({ uid: "peer@shbs-session" });
  const before = renderSessionCalendar([event(), peer]);
  const after = renderSessionCalendar([event({
    startsAt: new Date("2026-11-03T05:00:00Z"),
    endsAt: new Date("2026-11-03T05:45:00Z"), revision: 2,
  }), peer]);
  expect(before).toContain("UID:commitment-opaque@shbs-session\r\n");
  expect(after).toContain("UID:commitment-opaque@shbs-session\r\nSEQUENCE:2");
  expect(after.match(/DTSTART:20261102T040000Z/g)).toHaveLength(1);
  expect(after).toContain("DTSTART:20261103T050000Z");
});

it("publishes a cancellation tombstone without cancelling another event", () => {
  const calendar = renderSessionCalendar([event({ cancelled: true, revision: 3 }), event({ uid: "peer@shbs-session" })]);
  expect(calendar.match(/STATUS:CANCELLED/g)).toHaveLength(1);
  expect(calendar.match(/STATUS:CONFIRMED/g)).toHaveLength(1);
  expect(calendar).toContain("SEQUENCE:3");
  expect(calendar).not.toContain("METHOD:CANCEL");
});

it("escapes injection and folds multilingual values at 75 UTF-8 octets", () => {
  const calendar = renderSessionCalendar([event({ location: `楼${"中".repeat(80)}\\;room,1\r\nATTENDEE:private@example.test` })]);
  for (const line of calendar.split("\r\n")) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
  const unfolded = calendar.replace(/\r\n /g, "");
  expect(unfolded).toContain("\\\\\\;room\\,1\\nATTENDEE:");
  expect(calendar).not.toMatch(/\r\nATTENDEE:/);
  expect(calendar).not.toContain("�");
  expect(calendar).toContain("CLASS:PRIVATE");
});

it("strips RFC 5545 disallowed control characters while preserving tabs and line breaks", () => {
  const calendar = renderSessionCalendar([
    event({
      uid: "id\u0000\u0007\u0008\u000B\u000C\u001F\u007F@shbs-session",
      location: "Room\u0000\u0001\u001B 101\tWing\r\nFloor 2\u007F",
    }),
  ]);
  expect(calendar).toContain("UID:id@shbs-session\r\n");
  expect(calendar).toContain("LOCATION:Room 101\tWing\\nFloor 2\r\n");
  expect(calendar).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/);
});

it("rejects duplicate identities, invalid dates and backwards intervals", () => {
  expect(() => renderSessionCalendar([event(), event()])).toThrow();
  expect(() => renderSessionCalendar([event({ updatedAt: new Date("invalid") })])).toThrow();
  expect(() => renderSessionCalendar([event({ endsAt: new Date("2026-11-02T03:00:00Z") })])).toThrow();
});

it.each([
  { location: "a".repeat(66), expected: `LOCATION:${"a".repeat(66)}\r\n` },
  { location: "中".repeat(22), expected: `LOCATION:${"中".repeat(22)}\r\n` },
  { location: "a".repeat(67), expected: `LOCATION:${"a".repeat(66)}\r\n a\r\n` },
  { location: "中".repeat(23), expected: `LOCATION:${"中".repeat(22)}\r\n 中\r\n` },
])("preserves exact folding at the 75-byte boundary ($location)", ({ location, expected }) => {
  expect(renderSessionCalendar([event({ location })])).toContain(expected);
});

it("enforces RFC 5545 32-bit signed SEQUENCE bounds and saturates combined revisions safely", () => {
  expect(renderSessionCalendar([event({ revision: MAX_ICS_SEQUENCE })])).toContain(
    `SEQUENCE:${MAX_ICS_SEQUENCE}`,
  );
  expect(() =>
    renderSessionCalendar([event({ revision: MAX_ICS_SEQUENCE + 1 })]),
  ).toThrow();
  expect(
    computeSessionCalendarRevision({
      baseVersion: MAX_ICS_SEQUENCE,
      refreshVersion: 5,
      excuseVersions: [1, 2],
    }),
  ).toBe(MAX_ICS_SEQUENCE);
  expect(
    computeSessionCalendarRevision({
      baseVersion: 1,
      refreshVersion: 2,
      excuseVersions: [1, 3],
    }),
  ).toBe(7);
});

it("evaluates participant and cohort excuse coverage across original and transferred tutee IDs", () => {
  const excuses = [
    { tuteeId: "orig-1", status: "EXCUSED" as const },
    { tuteeId: "exec-2", status: "APPROVED" as const },
    { tuteeId: "tutee-3", status: "PENDING_TUTOR" as const },
  ];
  expect(isParticipantEffectivelyExcused(["orig-1", "exec-1"], excuses)).toBe(true);
  expect(isParticipantEffectivelyExcused(["orig-2", "exec-2"], excuses)).toBe(true);
  expect(isParticipantEffectivelyExcused(["tutee-3"], excuses)).toBe(false);
  expect(
    areAllScheduledCohortParticipantsExcused(
      [{ tuteeIds: ["orig-1", "exec-1"] }, { tuteeIds: ["orig-2", "exec-2"] }],
      excuses,
    ),
  ).toBe(true);
  expect(
    areAllScheduledCohortParticipantsExcused(
      [{ tuteeIds: ["orig-1", "exec-1"] }, { tuteeIds: ["tutee-3"] }],
      excuses,
    ),
  ).toBe(false);
  expect(areAllScheduledCohortParticipantsExcused([], excuses)).toBe(false);
});
