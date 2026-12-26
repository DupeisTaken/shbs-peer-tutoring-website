import { describe, expect, it } from "vitest";
import {
  PATROL_CHANGED_MESSAGE,
  PUBLISHED_SESSION_DECLINE_MESSAGE,
  STALE_RECORD_MESSAGE,
  TRANSLATION_PAGE_MISSING,
  TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE,
  localizedLegacySignupDeclineError,
  localizedPatrolCorrectionError,
  localizedStaleRecordError,
} from "./domain-error-codes";
import { isActiveAccountState } from "~/server/auth/active-account";
import { isPlainRecord } from "./is-plain-record";
import {
  isAbortErrorMessage,
  isTransportNetworkMessage,
} from "./transport-error";

describe("domain-error-codes & shared utility leaves", () => {
  it("matches exact wire error messages and returns undefined for unrelated errors", () => {
    expect(
      localizedStaleRecordError(STALE_RECORD_MESSAGE, (k) => `tr:${k}`),
    ).toBe("tr:staleRecord");
    expect(localizedStaleRecordError("other", (k) => `tr:${k}`)).toBeUndefined();

    expect(
      localizedLegacySignupDeclineError(
        PUBLISHED_SESSION_DECLINE_MESSAGE,
        (k) => `tr:${k}`,
      ),
    ).toBe("tr:publishedSessionRecords");
    expect(
      localizedLegacySignupDeclineError("other", (k) => `tr:${k}`),
    ).toBeUndefined();

    expect(
      localizedPatrolCorrectionError(PATROL_CHANGED_MESSAGE, (k) => `tr:${k}`),
    ).toBe("tr:patrolChanged");
    expect(
      localizedPatrolCorrectionError("other", (k) => `tr:${k}`),
    ).toBeUndefined();

    expect(TRANSLATION_PAGE_MISSING).toBe("TRANSLATION_PAGE_MISSING");
    expect(TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE).toContain("Tutoring access");
  });

  it("classifies transport network messages separately from abort messages", () => {
    expect(isTransportNetworkMessage("TypeError: Failed to fetch")).toBe(true);
    expect(isTransportNetworkMessage("NetworkError when attempting")).toBe(true);
    expect(isTransportNetworkMessage("Load failed")).toBe(true);
    expect(isTransportNetworkMessage("Network request failed")).toBe(true);
    expect(isTransportNetworkMessage("signal is aborted")).toBe(false);
    expect(isTransportNetworkMessage(null)).toBe(false);

    expect(isAbortErrorMessage("signal is aborted without reason")).toBe(true);
    expect(isAbortErrorMessage("The user aborted a request.")).toBe(true);
    expect(isAbortErrorMessage("Failed to fetch")).toBe(false);
  });

  it("evaluates isActiveAccountState and isPlainRecord accurately", () => {
    const active = {
      id: "u1",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    };
    expect(isActiveAccountState(active)).toBe(true);
    expect(
      isActiveAccountState({ ...active, suspendedAt: new Date() }),
    ).toBe(false);
    expect(
      isActiveAccountState({ ...active, mergedIntoId: "u2" }),
    ).toBe(false);
    expect(
      isActiveAccountState({ ...active, recoveryVoidedAt: new Date() }),
    ).toBe(false);
    expect(isActiveAccountState(null)).toBe(false);

    expect(isPlainRecord({ a: 1 })).toBe(true);
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord([])).toBe(false);
    expect(isPlainRecord(null)).toBe(false);
    expect(isPlainRecord("str")).toBe(false);
  });
});
