import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "~/server/transactions";

vi.mock("~/server/participant-source-restrictions", () => ({
  participantSourceRestrictions: vi.fn(),
}));

import { participantSourceRestrictions } from "~/server/participant-source-restrictions";
import {
  assertEmailMatchedTutorReusable,
  emailMatchedTutorBlockReason,
} from "~/server/auth/registration";

function makeTx(options?: {
  linkedUserId?: string | null;
  retainedOwnerUserId?: string | null;
  ownership?: { readerUserId: string | null; quarantineUserIds: string[] } | null;
  consolidationActive?: boolean;
}) {
  return {
    tutor: {
      findUnique: vi.fn(async () => ({
        user: options?.linkedUserId ? { id: options.linkedUserId } : null,
        retainedOwner: options?.retainedOwnerUserId
          ? { userId: options.retainedOwnerUserId }
          : null,
      })),
    },
    historyRowOwnership: {
      findUnique: vi.fn(async () => options?.ownership ?? null),
    },
    participantConsolidation: {
      findUnique: vi.fn(async () =>
        options?.consolidationActive === undefined
          ? null
          : { active: options.consolidationActive },
      ),
    },
  } as unknown as TransactionDb;
}

describe("emailMatchedTutorBlockReason & assertEmailMatchedTutorReusable (#1109)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(participantSourceRestrictions).mockResolvedValue({
      kind: "TUTOR",
      sourceId: "tutor-1",
      sourceUserIds: [],
      ownershipRevision: null,
      retained: null,
      direct: null,
      receiptIds: [],
      accounts: [],
      blockers: [],
    });
  });

  it("blocks linked, retained-owner, history-owned, quarantined, consolidated, and source-restricted tutors", async () => {
    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({ linkedUserId: "other-user" }),
        "tutor-1",
        "target-user",
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({ retainedOwnerUserId: "other-user" }),
        "tutor-1",
        "target-user",
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Accountless applicant/registration cannot claim a detached retained-owner tutor.
    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({ retainedOwnerUserId: "detached-owner" }),
        "tutor-1",
        null,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({
          ownership: {
            readerUserId: "target-user",
            quarantineUserIds: ["target-user"],
          },
        }),
        "tutor-1",
        "target-user",
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({
          ownership: { readerUserId: null, quarantineUserIds: [] },
        }),
        "tutor-1",
        null,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({ consolidationActive: true }),
        "tutor-1",
        "target-user",
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    vi.mocked(participantSourceRestrictions).mockResolvedValueOnce({
      kind: "TUTOR",
      sourceId: "tutor-1",
      sourceUserIds: ["source-1"],
      ownershipRevision: null,
      retained: null,
      direct: null,
      receiptIds: [],
      accounts: [],
      blockers: [{ userId: "source-1", reason: "SUSPENDED" }],
    });
    await expect(
      assertEmailMatchedTutorReusable(makeTx(), "tutor-1", "target-user"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("exempts only the exact re-admitted user's VOIDED blocker while still rejecting SUSPENDED/SCHOOL_DEPARTURE/other users", () => {
    expect(
      emailMatchedTutorBlockReason({
        targetUserId: "user-1",
        linkedUserId: null,
        retainedOwnerUserId: "user-1",
        ownership: { readerUserId: "user-1", quarantineUserIds: [] },
        consolidationActive: false,
        restrictionBlockers: [{ userId: "user-1", reason: "VOIDED" }],
        allowVoidedUserId: "user-1",
      }),
    ).toBeNull();

    expect(
      emailMatchedTutorBlockReason({
        targetUserId: "user-1",
        linkedUserId: null,
        retainedOwnerUserId: "user-1",
        ownership: null,
        consolidationActive: false,
        restrictionBlockers: [
          { userId: "user-1", reason: "VOIDED" },
          { userId: "user-1", reason: "SCHOOL_DEPARTURE" },
        ],
        allowVoidedUserId: "user-1",
      }),
    ).toBe("SOURCE_RESTRICTION");

    expect(
      emailMatchedTutorBlockReason({
        targetUserId: "user-1",
        linkedUserId: null,
        retainedOwnerUserId: null,
        ownership: null,
        consolidationActive: false,
        restrictionBlockers: [{ userId: "other-user", reason: "VOIDED" }],
        allowVoidedUserId: "user-1",
      }),
    ).toBe("SOURCE_RESTRICTION");
  });
});
