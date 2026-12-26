/**
 * Public facade for management approval queueing, authority classification,
 * payload parsing, fingerprinting, and target evidence capture.
 *
 * Implementations live under `./approvals/*` (intentionally without an
 * `./approvals/index.ts` barrel to avoid module-resolution ambiguity with
 * this facade).
 */

export {
  ApprovalQueued,
  canRequestProposal,
  proposalAuthority,
} from "./approvals/authority";
export { canonicalJson, fingerprint } from "./approvals/fingerprint";
export {
  CATALOGUE_AUTHORITY_OPERATIONS,
  TRANSLATION_DESTINATION_APPROVAL_OPERATIONS,
  isTranslationDestinationApprovalOperation,
} from "./approvals/lock-plan";
export { parseProposal } from "./approvals/parse";
export { queueProposal, queueProposalPrelocked } from "./approvals/queue";
export {
  proposalTargets,
  type ProposalEvidenceOptions,
} from "./approvals/targets/index";
