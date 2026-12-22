import { describe, expect, it } from "vitest";
import {
  canSelfExcuseBeforeCutoff,
  classifyTuteeExcuseSubmission,
  formatExcuseAutoRedCardReason,
  isStaffReviewedAutoExcuseCard,
  parseExcuseAutoRedCardReason,
  planExcuseAutoRedCard,
  resolveLocalWallClockToUtc,
  resolveTuteeExcuseCutoff,
  selectAutoExcuseCardsToInvalidateOnRevocation,
  type AutoExcuseCardSnapshot,
} from "./tutee-excuse";

describe("tutee-excuse DST cutoff monotonicity & PG AT TIME ZONE parity (#1374)", () => {
  it("resolves fall-back repeated hours to the post-transition (later) UTC instant and stays monotonic", () => {
    // America/New_York fall-back: 2026-11-01 02:00 EDT (-04) -> 01:00 EST (-05).
    // 01:30 occurs at 05:30Z (EDT) and 06:30Z (EST). PG AT TIME ZONE chooses 06:30Z (EST).
    const startsAt = new Date("2026-11-02T15:00:00.000Z"); // 2026-11-02 10:00 EST
    const policy = {
      cutoffDays: 1,
      cutoffTimeEnabled: true,
      cutoffMinutes: 90, // 01:30
      timeZone: "America/New_York",
      sessionDate: "2026-11-02",
    };

    const resolved = resolveTuteeExcuseCutoff(startsAt, policy);
    expect(resolved.inclusive).toBe(true);
    expect(resolved.cutoffAt.toISOString()).toBe("2026-11-01T06:30:00.000Z");

    // 01:45 EDT (05:45Z) is BEFORE 01:30 EST (06:30Z) -> true, and stays true at 01:15 EST (06:15Z).
    const first0145Edt = new Date("2026-11-01T05:45:00.000Z");
    const second0115Est = new Date("2026-11-01T06:15:00.000Z");
    const exact0130Est = new Date("2026-11-01T06:30:00.000Z");
    const after0130Est = new Date("2026-11-01T06:30:00.001Z");

    expect(canSelfExcuseBeforeCutoff(startsAt, first0145Edt, policy)).toBe(true);
    expect(canSelfExcuseBeforeCutoff(startsAt, second0115Est, policy)).toBe(true);
    expect(canSelfExcuseBeforeCutoff(startsAt, exact0130Est, policy)).toBe(true);
    expect(canSelfExcuseBeforeCutoff(startsAt, after0130Est, policy)).toBe(false);
    expect(classifyTuteeExcuseSubmission(startsAt, after0130Est, policy)).toEqual({
      status: "PENDING_TUTOR",
      isLate: true,
    });

    // Edge minutes of repeated hour: 01:00 -> 06:00Z (EST), 02:00 -> 07:00Z (EST).
    expect(
      resolveLocalWallClockToUtc("2026-11-01", 60, "America/New_York").toISOString(),
    ).toBe("2026-11-01T06:00:00.000Z");
    expect(
      resolveLocalWallClockToUtc("2026-11-01", 120, "America/New_York").toISOString(),
    ).toBe("2026-11-01T07:00:00.000Z");

    // Verify monotonicity minute-by-minute across the entire 4-hour transition window.
    let sawFalse = false;
    for (let m = 0; m <= 240; m++) {
      const instant = new Date(Date.UTC(2026, 10, 1, 4, m, 0));
      const allowed = canSelfExcuseBeforeCutoff(startsAt, instant, policy);
      if (sawFalse) {
        expect(allowed).toBe(false);
      }
      if (!allowed) sawFalse = true;
    }
    expect(sawFalse).toBe(true);
  });

  it("resolves spring-forward nonexistent hours using the pre-transition offset matching PG AT TIME ZONE", () => {
    // America/New_York spring-forward: 2026-03-08 02:00 EST (-05) -> 03:00 EDT (-04).
    // 02:30 does not exist; PG applies pre-transition offset (-05) -> 07:30Z (03:30 EDT).
    const startsAt = new Date("2026-03-09T14:00:00.000Z");
    const policy = {
      cutoffDays: 1,
      cutoffTimeEnabled: true,
      cutoffMinutes: 150, // 02:30
      timeZone: "America/New_York",
      sessionDate: "2026-03-09",
    };

    const resolved = resolveTuteeExcuseCutoff(startsAt, policy);
    expect(resolved.cutoffAt.toISOString()).toBe("2026-03-08T07:30:00.000Z");
    expect(
      resolveLocalWallClockToUtc("2026-03-08", 120, "America/New_York").toISOString(),
    ).toBe("2026-03-08T07:00:00.000Z");
    expect(
      resolveLocalWallClockToUtc("2026-03-08", 180, "America/New_York").toISOString(),
    ).toBe("2026-03-08T07:00:00.000Z");

    expect(
      canSelfExcuseBeforeCutoff(startsAt, new Date("2026-03-08T07:30:00.000Z"), policy),
    ).toBe(true);
    expect(
      canSelfExcuseBeforeCutoff(startsAt, new Date("2026-03-08T07:30:00.001Z"), policy),
    ).toBe(false);
  });

  it("matches PG AT TIME ZONE on Europe/Dublin (negative DST), Pacific/Chatham (+12:45/+13:45), and midnight-DST zones", () => {
    // Europe/Dublin fall-back: 2026-10-25 02:00 IST (+01) -> 01:00 GMT (+00).
    // 01:30 occurs at 00:30Z (IST) and 01:30Z (GMT). Post-transition = 01:30Z.
    expect(
      resolveLocalWallClockToUtc("2026-10-25", 90, "Europe/Dublin").toISOString(),
    ).toBe("2026-10-25T01:30:00.000Z");
    // Europe/Dublin spring-forward: 2026-03-29 01:00 GMT (+00) -> 02:00 IST (+01).
    // 01:30 nonexistent; pre-transition (+00) -> 01:30Z (02:30 IST).
    expect(
      resolveLocalWallClockToUtc("2026-03-29", 90, "Europe/Dublin").toISOString(),
    ).toBe("2026-03-29T01:30:00.000Z");

    // Pacific/Chatham spring-forward: 2026-09-27 02:45 +12:45 -> 03:45 +13:45.
    // 03:00 nonexistent; pre-transition (+12:45) -> 2026-09-26T14:15:00.000Z.
    expect(
      resolveLocalWallClockToUtc("2026-09-27", 180, "Pacific/Chatham").toISOString(),
    ).toBe("2026-09-26T14:15:00.000Z");

    // America/Havana fall-back at midnight: 2026-11-01 01:00 CDT (-04) -> 00:00 CST (-05).
    // With cutoffTimeEnabled=false on cutoffDate=2026-10-31, next day 2026-11-01 00:00
    // resolves to post-transition 05:00Z (exclusive), matching PG `>= ('2026-11-01'::timestamp AT TIME ZONE 'America/Havana')`.
    const havanaStartsAt = new Date("2026-11-01T18:00:00.000Z");
    const havanaPolicy = {
      cutoffDays: 1,
      cutoffTimeEnabled: false,
      cutoffMinutes: 0,
      timeZone: "America/Havana",
      sessionDate: "2026-11-01",
    };
    const havanaCutoff = resolveTuteeExcuseCutoff(havanaStartsAt, havanaPolicy);
    expect(havanaCutoff.inclusive).toBe(false);
    expect(havanaCutoff.cutoffAt.toISOString()).toBe("2026-11-01T05:00:00.000Z");
    expect(
      canSelfExcuseBeforeCutoff(
        havanaStartsAt,
        new Date("2026-11-01T04:59:59.999Z"),
        havanaPolicy,
      ),
    ).toBe(true);
    expect(
      canSelfExcuseBeforeCutoff(
        havanaStartsAt,
        new Date("2026-11-01T05:00:00.000Z"),
        havanaPolicy,
      ),
    ).toBe(false);

    // America/Santiago spring-forward at midnight: 2026-09-06 00:00 -04 -> 01:00 -03.
    // Nonexistent 2026-09-06 00:00 resolves to 04:00Z (pre-transition -04).
    const santiagoPolicy = {
      cutoffDays: 1,
      cutoffTimeEnabled: false,
      cutoffMinutes: 0,
      timeZone: "America/Santiago",
      sessionDate: "2026-09-06",
    };
    expect(
      resolveTuteeExcuseCutoff(
        new Date("2026-09-06T16:00:00.000Z"),
        santiagoPolicy,
      ).cutoffAt.toISOString(),
    ).toBe("2026-09-06T04:00:00.000Z");
  });
});

describe("excuse auto red-card reason formatting/parsing", () => {
  it("round-trips canonical reasons and rejects malformed or non-positive strings", () => {
    const reason = formatExcuseAutoRedCardReason(6, 3);
    expect(reason).toBe(
      "Reached 6 excused absences (auto-issued red card per 3 excused absences).",
    );
    expect(parseExcuseAutoRedCardReason(reason)).toEqual({
      excusedCount: 6,
      threshold: 3,
    });
    expect(parseExcuseAutoRedCardReason(null)).toBeNull();
    expect(parseExcuseAutoRedCardReason("")).toBeNull();
    expect(
      parseExcuseAutoRedCardReason(
        "Reached 0 excused absences (auto-issued red card per 3 excused absences).",
      ),
    ).toBeNull();
    expect(parseExcuseAutoRedCardReason("Manual tutor card")).toBeNull();
  });
});

describe("excuse auto red-card award & revocation engine (#1373, #1388, #1392)", () => {
  const t1 = new Date("2026-10-01T10:00:00.000Z");
  const t2 = new Date("2026-10-10T10:00:00.000Z");

  function makeCard(
    overrides: Partial<AutoExcuseCardSnapshot> & {
      id: string;
      excuseId: string;
    },
  ): AutoExcuseCardSnapshot {
    return {
      reviewStatus: "VALID",
      reviewedById: null,
      reason: formatExcuseAutoRedCardReason(3, 3),
      createdAt: t1,
      ...overrides,
    };
  }

  it("#1373 awards milestone 2 when re-submitting a previously cancelled excuse that holds milestone 1's card", () => {
    // E1, E2, E3 (C1@3 on E3) -> E4 -> cancel E3 (C1@3 stays VALID) -> E5 -> E6 -> re-submit E3 (5 -> 6).
    const card1 = makeCard({
      id: "card-1",
      excuseId: "E3",
      reason: formatExcuseAutoRedCardReason(3, 3),
      createdAt: t1,
    });

    // Cancelling E3 while E4 keeps count at 3 preserves card1.
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 3,
        threshold: 3,
        validAutoExcuseCards: [card1],
        revokedExcuseId: "E3",
      }),
    ).toEqual([]);

    // Re-submitting E3 at count 5 -> 6 MUST award milestone 2!
    const plan = planExcuseAutoRedCard({
      previousExcusedCount: 5,
      threshold: 3,
      disciplineEnabled: true,
      alreadyEffective: false,
      existingAutoExcuseCards: [card1],
    });
    expect(plan).toEqual({
      nextExcusedCount: 6,
      shouldAwardRedCard: true,
      excusesUntilNextRedCard: 1,
    });
  });

  it("#1388 revokes milestone-2 card on out-of-order cancel with legacy absences so re-crossing never double-awards", () => {
    // 3 legacy -> E4, E5, E6 (C1@6 on E6) -> E7 (7) -> cancel E6 (6, C1 stays) -> cancel E7 (5 -> revoke C1!) -> E8 (5->6 -> 1 valid card).
    const card1 = makeCard({
      id: "card-1",
      excuseId: "E6",
      reason: formatExcuseAutoRedCardReason(6, 3),
      createdAt: t2,
    });

    // Cancel E6 while E7 keeps count at 6 -> C1@6 stays VALID.
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 6,
        threshold: 3,
        validAutoExcuseCards: [card1],
        revokedExcuseId: "E6",
      }),
    ).toEqual([]);

    // Cancel E7 (6 -> 5): C1@6 is linked to E6 (not E7), and 1 <= floor(5/3),
    // yet awardedAtCount 6 > 5, so C1@6 MUST be revoked!
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 5,
        threshold: 3,
        validAutoExcuseCards: [card1],
        revokedExcuseId: "E7",
      }),
    ).toEqual(["card-1"]);

    // After C1 is system-invalidated (reviewedById: null), submitting E8 (5 -> 6) awards 1 fresh card.
    const invalidatedCard1: AutoExcuseCardSnapshot = {
      ...card1,
      reviewStatus: "INVALID",
      reviewedById: null,
    };
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 5,
        threshold: 3,
        disciplineEnabled: true,
        existingAutoExcuseCards: [invalidatedCard1],
      }),
    ).toEqual({
      nextExcusedCount: 6,
      shouldAwardRedCard: true,
      excusesUntilNextRedCard: 1,
    });
  });

  it("preserves milestone-1 VALID card when milestone-2 card was staff-overturned and count drops 6 -> 5 (even on shared excuseId)", () => {
    const card1 = makeCard({
      id: "card-1",
      excuseId: "E3",
      reason: formatExcuseAutoRedCardReason(3, 3),
      createdAt: t1,
    });
    const card2Overturned = makeCard({
      id: "card-2",
      excuseId: "E3",
      reviewStatus: "INVALID",
      reviewedById: "admin-1",
      reason: formatExcuseAutoRedCardReason(6, 3),
      createdAt: t2,
    });

    // Cancelling E6 (or E3) dropping 6 -> 5 MUST NOT revoke card-1 (awardedAtCount 3 <= 5).
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 5,
        threshold: 3,
        validAutoExcuseCards: [card1, card2Overturned],
        revokedExcuseId: "E3",
      }),
    ).toEqual([]);

    // Re-crossing 5 -> 6 does NOT re-award milestone 6 because staff overturned it;
    // next red card is at milestone 9 (4 excuses away from 5).
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 5,
        threshold: 3,
        disciplineEnabled: true,
        existingAutoExcuseCards: [card1, card2Overturned],
      }),
    ).toEqual({
      nextExcusedCount: 6,
      shouldAwardRedCard: false,
      excusesUntilNextRedCard: 4,
    });
  });

  it("revokes milestone-2 VALID card on out-of-order cancel when milestone-1 card was staff-overturned", () => {
    const card1Overturned = makeCard({
      id: "card-1",
      excuseId: "E3",
      reviewStatus: "INVALID",
      reviewedById: "admin-1",
      reason: formatExcuseAutoRedCardReason(3, 3),
      createdAt: t1,
    });
    const card2 = makeCard({
      id: "card-2",
      excuseId: "E6",
      reason: formatExcuseAutoRedCardReason(6, 3),
      createdAt: t2,
    });

    // Cancel E7 (6 -> 5): card-2 (awardedAtCount 6 > 5) is revoked; overturned card-1 is untouched.
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 5,
        threshold: 3,
        validAutoExcuseCards: [card1Overturned, card2],
        revokedExcuseId: "E7",
      }),
    ).toEqual(["card-2"]);
  });

  it("#1392 never system-invalidates staff-upheld VALID cards and prevents double-awarding on re-cross (including legacy baseline)", () => {
    const upheldAt6 = makeCard({
      id: "card-upheld-6",
      excuseId: "E6",
      reviewStatus: "VALID",
      reviewedById: "admin-1",
      reason: formatExcuseAutoRedCardReason(6, 3),
      createdAt: t2,
    });

    // Even when threshold = 0 or count drops below 6, staff-upheld card is NEVER invalidated.
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 5,
        threshold: 3,
        validAutoExcuseCards: [upheldAt6],
        revokedExcuseId: "E6",
      }),
    ).toEqual([]);
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 5,
        threshold: 0,
        validAutoExcuseCards: [upheldAt6],
        revokedExcuseId: "E6",
      }),
    ).toEqual([]);

    // With 3 legacy absences + upheld card at 6, re-crossing 5 -> 6 MUST NOT mint a 2nd card.
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 5,
        threshold: 3,
        disciplineEnabled: true,
        existingAutoExcuseCards: [upheldAt6],
      }),
    ).toEqual({
      nextExcusedCount: 6,
      shouldAwardRedCard: false,
      excusesUntilNextRedCard: 4,
    });

    // And a staff-upheld card at 6 MUST NOT evict an unreviewed card at 3 when count drops 6 -> 5.
    const unreviewedAt3 = makeCard({
      id: "card-3",
      excuseId: "E3",
      reason: formatExcuseAutoRedCardReason(3, 3),
      createdAt: t1,
    });
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 5,
        threshold: 3,
        validAutoExcuseCards: [unreviewedAt3],
        staffReviewedValidCards: [{ reason: upheldAt6.reason }],
        revokedExcuseId: "E6",
      }),
    ).toEqual([]);

    // Yet if threshold was raised 3 -> 5 (so upheldAt6 is off-grid: 6 % 5 !== 0),
    // the unreviewed card at 3 IS revoked monotonically at BOTH remaining = 6 AND remaining = 5
    // (whether passed via staffReviewedValidCards or embedded in validAutoExcuseCards).
    for (const remainingExcusedCount of [6, 5]) {
      expect(
        selectAutoExcuseCardsToInvalidateOnRevocation({
          remainingExcusedCount,
          threshold: 5,
          validAutoExcuseCards: [unreviewedAt3],
          staffReviewedValidCards: [{ reason: upheldAt6.reason }],
          revokedExcuseId: "E7",
        }),
      ).toEqual(["card-3"]);
      expect(
        selectAutoExcuseCardsToInvalidateOnRevocation({
          remainingExcusedCount,
          threshold: 5,
          validAutoExcuseCards: [unreviewedAt3, upheldAt6],
          revokedExcuseId: "E7",
        }),
      ).toEqual(["card-3"]);
    }
  });

  it("handles unparseable legacy reasons without infinite loops in excusesUntilNextRedCard", () => {
    const legacyCard = makeCard({
      id: "legacy-1",
      excuseId: "E3",
      reason: null,
    });
    // At count 2 -> 3, legacyCard fills milestone 1 (floor(3/3) = 1), so next is 6 (4 away).
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 2,
        threshold: 3,
        disciplineEnabled: true,
        existingAutoExcuseCards: [legacyCard],
      }),
    ).toEqual({
      nextExcusedCount: 3,
      shouldAwardRedCard: false,
      excusesUntilNextRedCard: 4,
    });
    // At count 5 -> 6, floor(6/3) = 2 > 1, so milestone 2 awards cleanly.
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 5,
        threshold: 3,
        disciplineEnabled: true,
        existingAutoExcuseCards: [legacyCard],
      }),
    ).toEqual({
      nextExcusedCount: 6,
      shouldAwardRedCard: true,
      excusesUntilNextRedCard: 1,
    });
  });

  it("does not double-count a staff-upheld future-milestone VALID card against earlier milestones (Round-2 audit)", () => {
    // E1..E6 -> C1@3 (unreviewed), C2@6 (staff-upheld). Cancel E6..E3 (remaining = 2):
    // C1@3 is revoked while C2@6 stays VALID (#1392). Re-crossing 2 -> 3 MUST award at 3
    // (C2@6 already reserves milestone 6), and then 5 -> 6 is covered by C2@6 -> 2 VALID cards at count 6.
    const upheldAt6 = makeCard({
      id: "card-upheld-6",
      excuseId: "E6",
      reviewStatus: "VALID",
      reviewedById: "admin-1",
      reason: formatExcuseAutoRedCardReason(6, 3),
      createdAt: t2,
    });
    const revokedAt3 = makeCard({
      id: "card-revoked-3",
      excuseId: "E3",
      reviewStatus: "INVALID",
      reviewedById: null,
      reason: formatExcuseAutoRedCardReason(3, 3),
      createdAt: t1,
    });

    // At count 2 -> 3, milestone 3 MUST award (excusesUntilNextRedCard = 1, not 7).
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 2,
        threshold: 3,
        disciplineEnabled: true,
        existingAutoExcuseCards: [revokedAt3, upheldAt6],
      }),
    ).toEqual({
      nextExcusedCount: 3,
      shouldAwardRedCard: true,
      excusesUntilNextRedCard: 1,
    });

    // After C3@3 is issued, reaching 5 -> 6 is covered by C2@6 (no 3rd card; next is at 9).
    const newCardAt3 = makeCard({
      id: "card-new-3",
      excuseId: "E3",
      reason: formatExcuseAutoRedCardReason(3, 3),
      createdAt: t2,
    });
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 5,
        threshold: 3,
        disciplineEnabled: true,
        existingAutoExcuseCards: [newCardAt3, upheldAt6],
      }),
    ).toEqual({
      nextExcusedCount: 6,
      shouldAwardRedCard: false,
      excusesUntilNextRedCard: 4,
    });

    // Off-grid after threshold change (3 -> 5): C2@6 is NOT a multiple of 5, so it DOES
    // consume the 1 slot at count 5 (preventing an excess 2nd card at 5).
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 4,
        threshold: 5,
        disciplineEnabled: true,
        existingAutoExcuseCards: [upheldAt6],
      }),
    ).toEqual({
      nextExcusedCount: 5,
      shouldAwardRedCard: false,
      excusesUntilNextRedCard: 6,
    });
  });

  it("does not let a higher-milestone parseable card combine with an unparseable legacy card to falsely block a lower milestone (Round-2 audit)", () => {
    const legacyCard = makeCard({
      id: "legacy-1",
      excuseId: "E3",
      reason: null,
      createdAt: t1,
    });
    const overturnedAt9 = makeCard({
      id: "card-overturned-9",
      excuseId: "E9",
      reviewStatus: "INVALID",
      reviewedById: "admin-1",
      reason: formatExcuseAutoRedCardReason(9, 3),
      createdAt: t2,
    });

    // At count 5 -> 6 (floor(6/3) = 2), legacyCard occupies 1 slot and overturnedAt9 reserves
    // future milestone 9 (NOT milestone 6), so milestone 6 MUST still award!
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 5,
        threshold: 3,
        disciplineEnabled: true,
        existingAutoExcuseCards: [legacyCard, overturnedAt9],
      }),
    ).toEqual({
      nextExcusedCount: 6,
      shouldAwardRedCard: true,
      excusesUntilNextRedCard: 1,
    });
  });

  it("#1426 treats historical reviewedById === null cards with a REJECTED StudentAppeal as staff-reviewed and counts them in milestone slot accounting", () => {
    const historicalRejectedAt6 = makeCard({
      id: "card-hist-6",
      excuseId: "E6",
      reviewStatus: "VALID",
      reviewedById: null,
      hasRejectedAppeal: true,
      reason: formatExcuseAutoRedCardReason(6, 3),
      createdAt: t2,
    });
    const unreviewedAt3 = makeCard({
      id: "card-3",
      excuseId: "E3",
      reviewStatus: "VALID",
      reviewedById: null,
      hasRejectedAppeal: false,
      reason: formatExcuseAutoRedCardReason(3, 3),
      createdAt: t1,
    });

    expect(isStaffReviewedAutoExcuseCard(historicalRejectedAt6)).toBe(true);
    expect(isStaffReviewedAutoExcuseCard(unreviewedAt3)).toBe(false);

    // Never invalidated when count drops below milestone or when threshold is disabled (0).
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 5,
        threshold: 3,
        validAutoExcuseCards: [historicalRejectedAt6],
        revokedExcuseId: "E6",
      }),
    ).toEqual([]);
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 0,
        threshold: 0,
        validAutoExcuseCards: [historicalRejectedAt6],
        revokedExcuseId: "E6",
      }),
    ).toEqual([]);

    // Constant threshold 3: future on-grid rejected-appeal card at 6 preserves unreviewed card at 3 when count drops 6 -> 5.
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 5,
        threshold: 3,
        validAutoExcuseCards: [unreviewedAt3, historicalRejectedAt6],
        revokedExcuseId: "E6",
      }),
    ).toEqual([]);

    // Raised threshold 3 -> 5: off-grid historical rejected-appeal card at 6 (6 % 5 !== 0)
    // consumes the 1 slot at remaining = 5 and remaining = 6, matching explicit staffReviewedValidCards.
    for (const remainingExcusedCount of [6, 5]) {
      expect(
        selectAutoExcuseCardsToInvalidateOnRevocation({
          remainingExcusedCount,
          threshold: 5,
          validAutoExcuseCards: [unreviewedAt3, historicalRejectedAt6],
          revokedExcuseId: "E7",
        }),
      ).toEqual(["card-3"]);
      expect(
        selectAutoExcuseCardsToInvalidateOnRevocation({
          remainingExcusedCount,
          threshold: 5,
          validAutoExcuseCards: [unreviewedAt3],
          staffReviewedValidCards: [{ reason: historicalRejectedAt6.reason }],
          revokedExcuseId: "E7",
        }),
      ).toEqual(["card-3"]);
    }

    // Re-crossing 5 -> 6 does not double-award milestone 6.
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 5,
        threshold: 3,
        disciplineEnabled: true,
        existingAutoExcuseCards: [historicalRejectedAt6],
      }),
    ).toEqual({
      nextExcusedCount: 6,
      shouldAwardRedCard: false,
      excusesUntilNextRedCard: 4,
    });

    // An already-INVALID card with reviewedById === null and hasRejectedAppeal === true
    // (wrongly system-invalidated before #1426) must NOT be misclassified as staff-overturned.
    const wronglyInvalidatedHistorical: AutoExcuseCardSnapshot = {
      ...historicalRejectedAt6,
      reviewStatus: "INVALID",
      reviewedById: null,
      hasRejectedAppeal: true,
    };
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 5,
        threshold: 3,
        disciplineEnabled: true,
        existingAutoExcuseCards: [wronglyInvalidatedHistorical],
      }),
    ).toEqual({
      nextExcusedCount: 6,
      shouldAwardRedCard: true,
      excusesUntilNextRedCard: 1,
    });
  });
});
