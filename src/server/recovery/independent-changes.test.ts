import { expect, it } from "vitest";
import {
  preservedRecoveryChange,
  preservedRecoveryEvent,
} from "./independent-changes";

const change = {
  entity: "User",
  operation: "UPDATE",
  before: {},
  after: {},
  changedFields: ["name", "profileVersion"],
};
it("preserves an independent account email-language edit without admitting adjacent authority changes", () => {
  expect(
    preservedRecoveryChange({ ...change, changedFields: ["emailLocale"] }),
  ).toBe(true);
  expect(
    preservedRecoveryChange({
      ...change,
      changedFields: ["emailLocale", "mergedIntoId"],
    }),
  ).toBe(false);
});
it("preserves live history invalidation epochs without adopting ownership or execution changes", () => {
  const epoch = {
    ...change,
    changedFields: ["historyAccessRevision", "sessionVersion"],
  };
  expect(preservedRecoveryChange(epoch)).toBe(true);
  for (const field of [
    "mergedIntoId",
    "personId",
    "studentId",
    "tutorId",
    "recoveryVoidedAt",
  ])
    expect(
      preservedRecoveryChange({
        ...epoch,
        changedFields: [...epoch.changedFields, field],
      }),
    ).toBe(false);
  for (const entity of [
    "RetiredHistoryOwnership",
    "HistoryRowOwnership",
    "PersonHistoryCorrectionReceipt",
    "ParticipantConsolidation",
    "PairingExecutionSuccessor",
    "SessionPlanExecution",
    "SessionParticipantExecution",
    "SessionResponseExecution",
    "QualificationTransferGrant",
    "PersonParticipationTransferReceipt",
    "StudentRequestExecutionAssignment",
    "PersonPartitionReceipt",
  ]) {
    const authority = { ...change, entity, changedFields: ["revision"] };
    expect(preservedRecoveryChange(authority), entity).toBe(false);
    expect(preservedRecoveryEvent([epoch, authority]), entity).toBe(false);
  }
});
it("preserves journaled notification settings but rejects ownership rewrites and unknown coverage", () => {
  for (const operation of ["INSERT", "DELETE"]) {
    expect(
      preservedRecoveryChange({
        ...change,
        entity: "NotificationPreference",
        operation,
        changedFields: ["userId", "category", "badgeEnabled", "emailEnabled"],
      }),
    ).toBe(true);
  }
  expect(
    preservedRecoveryChange({
      ...change,
      entity: "NotificationPreference",
      changedFields: ["badgeEnabled", "emailEnabled"],
    }),
  ).toBe(true);
  for (const changedFields of [
    null,
    [],
    ["userId"],
    ["category"],
    ["futureField"],
  ])
    expect(
      preservedRecoveryChange({
        ...change,
        entity: "NotificationPreference",
        changedFields,
      }),
    ).toBe(false);
  expect(
    preservedRecoveryChange({
      ...change,
      changedFields: ["emailReviewRequests", "emailEventReminders"],
    }),
  ).toBe(true);
});
it("requires complete field-name evidence rather than equal redacted snapshots", () => {
  expect(preservedRecoveryChange(change)).toBe(true);
  for (const changedFields of [
    null,
    undefined,
    {},
    ["name", "mergedIntoId"],
    ["studentId"],
    ["tutorAccessRevoked"],
    ["personId"],
    ["futurePrivateField"],
  ])
    expect(preservedRecoveryChange({ ...change, changedFields })).toBe(false);
});
it("never infers a safe transaction from only some of its changes", () => {
  expect(preservedRecoveryEvent([])).toBe(false);
  expect(
    preservedRecoveryEvent([change, { ...change, entity: "Session" }]),
  ).toBe(false);
  for (const operation of ["INSERT", "DELETE"])
    expect(preservedRecoveryChange({ ...change, operation })).toBe(false);
});
it("does not classify a fresh tutor-role decision as unrelated access", () => {
  expect(
    preservedRecoveryChange({
      ...change,
      changedFields: ["role"],
      after: { role: "TUTOR" },
    }),
  ).toBe(false);
  expect(
    preservedRecoveryChange({
      ...change,
      changedFields: ["role"],
      after: { role: "ADMIN" },
    }),
  ).toBe(true);
});

it("preserves generated scheduling epochs only with supported independent authority changes", () => {
  for (const changedFields of [
    ["suspendedAt", "suspendedReason", "refreshAuthorityRevision"],
    ["role", "refreshAuthorityRevision"],
  ])
    expect(
      preservedRecoveryChange({
        ...change,
        changedFields,
        after: { role: "COORDINATOR" },
      }),
    ).toBe(true);
  for (const changedFields of [
    ["refreshAuthorityRevision"],
    ["name", "refreshAuthorityRevision"],
    ["mergedIntoId", "refreshAuthorityRevision"],
    ["role", "mergedIntoId", "refreshAuthorityRevision"],
  ])
    expect(
      preservedRecoveryChange({
        ...change,
        changedFields,
        after: { role: "COORDINATOR" },
      }),
    ).toBe(false);
  expect(
    preservedRecoveryChange({
      ...change,
      changedFields: ["role", "refreshAuthorityRevision"],
      after: { role: "TUTOR" },
    }),
  ).toBe(false);
  expect(
    preservedRecoveryChange({
      ...change,
      entity: "ScheduledProgramRefresh",
      changedFields: ["state", "version"],
    }),
  ).toBe(false);
});

it("preserves User.sessionRevokedAt alongside sessionVersion without admitting ownership changes", () => {
  expect(
    preservedRecoveryChange({
      ...change,
      changedFields: ["sessionRevokedAt", "sessionVersion"],
    }),
  ).toBe(true);
  expect(
    preservedRecoveryChange({
      ...change,
      changedFields: ["sessionRevokedAt", "mergedIntoId"],
    }),
  ).toBe(false);
});

it("preserves consumedAt revocations on EmailVerificationCode and PasswordResetToken (redacted PG snapshots and monotonic values)", () => {
  for (const entity of ["EmailVerificationCode", "PasswordResetToken"]) {
    expect(
      preservedRecoveryChange({
        entity,
        operation: "UPDATE",
        changedFields: ["consumedAt"],
        before: {
          id: "tok_1",
          userId: "u_1",
          expiresAt: "2026-12-28T00:00:00.000Z",
        },
        after: {
          id: "tok_1",
          userId: "u_1",
          expiresAt: "2026-12-28T00:00:00.000Z",
        },
      }),
      `${entity} redacted recovery_safe_row snapshot`,
    ).toBe(true);
    expect(
      preservedRecoveryChange({
        entity,
        operation: "UPDATE",
        changedFields: ["consumedAt"],
        before: { consumedAt: null },
        after: { consumedAt: "2026-12-27T00:00:00.000Z" },
      }),
      `${entity} null -> timestamp`,
    ).toBe(true);

    // Reject un-consumption, overwrite of already-consumed rows, invalid timestamps, extra fields, and INSERT/DELETE.
    expect(
      preservedRecoveryChange({
        entity,
        operation: "UPDATE",
        changedFields: ["consumedAt"],
        before: { consumedAt: "2026-12-26T00:00:00.000Z" },
        after: { consumedAt: null },
      }),
    ).toBe(false);
    expect(
      preservedRecoveryChange({
        entity,
        operation: "UPDATE",
        changedFields: ["consumedAt"],
        before: { consumedAt: "2026-12-26T00:00:00.000Z" },
        after: { consumedAt: "2026-12-27T00:00:00.000Z" },
      }),
    ).toBe(false);
    expect(
      preservedRecoveryChange({
        entity,
        operation: "UPDATE",
        changedFields: ["consumedAt"],
        before: { consumedAt: null },
        after: { consumedAt: "not-a-timestamp" },
      }),
    ).toBe(false);
    expect(
      preservedRecoveryChange({
        entity,
        operation: "UPDATE",
        changedFields: ["consumedAt", "expiresAt"],
        before: { consumedAt: null },
        after: { consumedAt: "2026-12-27T00:00:00.000Z" },
      }),
    ).toBe(false);
    expect(
      preservedRecoveryChange({
        entity,
        operation: "INSERT",
        changedFields: ["consumedAt"],
        before: null,
        after: { consumedAt: "2026-12-27T00:00:00.000Z" },
      }),
    ).toBe(false);
  }
});
