/**
 * Server-side record transfer facade.
 *
 * Preserves the public module surface for archive export, preview-ticket
 * signing, canonical user-profile locking, and transactional preview/apply
 * execution while implementation lives in focused sibling modules:
 * - `./record-transfer/catalogue-and-export`
 * - `./record-transfer/historical-validation`
 * - `./record-transfer/apply`
 */
export {
  exportRecords,
  previewTicket,
  RECORD_TABLES,
  verifyPreviewTicket,
  type TransferSummary,
} from "./record-transfer/catalogue-and-export";
export {
  applyRecords,
  lockRecordTransferUserProfiles,
} from "./record-transfer/apply";
