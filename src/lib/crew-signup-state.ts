export type SignedInCrewApplicationStatus =
  | "PENDING"
  | "ACCEPTED"
  | "REJECTED";

export type SignedInCrewInvitationState =
  | "AVAILABLE"
  | "USED"
  | "EXPIRED"
  | "UNAVAILABLE";

export type SignedInCrewApplicationSummary = {
  id: string;
  status: SignedInCrewApplicationStatus;
  invitationState: SignedInCrewInvitationState | null;
};

export type SignedInCrewPendingReceipt = {
  applicationId: string;
  previousApplicationId: string | null;
};

export type SignedInCrewView =
  | { kind: "pending"; temporaryReceipt: boolean }
  | {
      kind: "accepted";
      invitationState: Exclude<SignedInCrewInvitationState, "EXPIRED">;
    }
  | { kind: "form"; priorOutcome: "REJECTED" | "EXPIRED" | null };

/**
 * Resolve which signed-in Crew signup view to render for an eligible non-member.
 * Fresh authoritative query status supersedes the temporary post-submit receipt
 * once the read catches up past the pre-submit application. An expired accepted
 * invitation falls through to the reapplication form while active, used, and
 * unavailable accepted states remain guarded.
 */
export function resolveSignedInCrewView(input: {
  application: SignedInCrewApplicationSummary | null | undefined;
  pendingReceipt: SignedInCrewPendingReceipt | null;
}): SignedInCrewView {
  const { application, pendingReceipt } = input;
  const receiptSuperseded =
    pendingReceipt === null ||
    (application != null &&
      (application.id === pendingReceipt.applicationId ||
        application.id !== pendingReceipt.previousApplicationId));

  if (!receiptSuperseded) {
    return { kind: "pending", temporaryReceipt: true };
  }

  if (application?.status === "PENDING") {
    return { kind: "pending", temporaryReceipt: false };
  }

  if (application?.status === "ACCEPTED") {
    const invitationState = application.invitationState ?? "UNAVAILABLE";
    if (invitationState === "EXPIRED") {
      return { kind: "form", priorOutcome: "EXPIRED" };
    }
    return { kind: "accepted", invitationState };
  }

  return {
    kind: "form",
    priorOutcome: application?.status === "REJECTED" ? "REJECTED" : null,
  };
}
