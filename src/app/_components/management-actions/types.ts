import type { RouterOutputs } from "~/trpc/react";

export type ApprovalRequest = RouterOutputs["approval"]["list"]["rows"][number];

export type ApprovalState = "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";

export type ApprovalActionFailure = {
  id: number;
  requestId: string;
  action: "decide" | "cancel";
  errorKey: string;
  message: string;
};

export type ApprovalListView = {
  state: ApprovalState | "";
  page: number;
  requesterId: string;
};

export type ActionFailureHandler = (
  requestId: string,
  action: "decide" | "cancel",
  message: string,
) => void;

export type ClearActionFailureHandler = (requestId: string) => void;
