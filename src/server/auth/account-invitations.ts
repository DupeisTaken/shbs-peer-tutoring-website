/**
 * Unified account invitation envelope lifecycle.
 *
 * Thin public facade re-exporting primitives (`./invitations/primitives`),
 * staging/delivery (`./invitations/delivery`), verification/inspection
 * (`./invitations/verification`), and redemption/login (`./invitations/redemption`).
 */
export {
  type InvitationSource,
  type DeliverAccountInvitationInput,
  type StagedAccountInvitation,
  historyInvitationDigest,
  invitationEmailOwner,
  invitationProfile,
} from "./invitations/primitives";

export {
  issueViewerAccountInvitation,
  issueHistoryAccountInvitation,
  issueSurveyAccountInvitation,
  stageAccountInvitation,
  dispatchStagedAccountInvitation,
  abortStagedAccountInvitation,
  deliverAccountInvitation,
} from "./invitations/delivery";

export {
  enterDisplayedInvitation,
  emailDisplayedInvitation,
  sendInvitationVerification,
  inspectAccountInvitation,
  verifyAccountInvitation,
} from "./invitations/verification";

export {
  consumeInvitationLogin,
  redeemAccountInvitation,
} from "./invitations/redemption";
