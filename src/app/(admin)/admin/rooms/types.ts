import { hmToMin } from "~/lib/time";

export type Block = {
  id: string;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  reason: string | null;
};

export type CatalogSlot = {
  id: string;
  label: string;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  active: boolean;
};

export type Room = {
  id: string;
  name: string;
  restrictToAllowedSlots?: boolean;
  allowedSlots?: readonly { slotId: string }[];
  unavailabilities: Block[];
};

export type AvailabilityDraft = {
  restrictToAllowedSlots: boolean;
  allowedSlotIds: string[];
};

export type Draft = {
  id?: string;
  dayOfWeek: number;
  start: string;
  end: string;
  reason: string;
};

export type BulkDraft = {
  ids?: string[];
  roomIds: string[];
  daysOfWeek: number[];
  start: string;
  end: string;
  reason: string;
};

export type Feedback = {
  message: string;
  error?: boolean;
  requestId?: string;
} | null;

export type WriteError = {
  message: string;
  data?: { approvalId?: string | null; code?: string | null } | null;
};

export const EMPTY_BLOCK_DRAFT: Draft = {
  dayOfWeek: 1,
  start: "12:00",
  end: "13:00",
  reason: "",
};

export const EMPTY_BULK_DRAFT: BulkDraft = {
  roomIds: [],
  daysOfWeek: [1, 2, 3, 4],
  start: "19:00",
  end: "21:00",
  reason: "",
};

export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
export const CONTROL_CLASS = "min-h-11 lg:min-h-10";
export const COMPACT_CLASS = "min-h-11 lg:min-h-8";

export function isValidTimeRange(start: string, end: string): boolean {
  return (
    TIME_PATTERN.test(start) &&
    (TIME_PATTERN.test(end) || end === "24:00") &&
    hmToMin(end) > hmToMin(start)
  );
}
