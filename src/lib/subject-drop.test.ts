import { describe, expect, it } from "vitest";
import {
  SUBJECT_DROP_COOLDOWN_DAYS,
  SUBJECT_DROP_COOLDOWN_MS,
  activeDroppedSubjectIds,
  canReopenSubjectDrop,
  canRequestSubjectDrop,
  computeSubjectDropReopenEligibleAt,
  cooldownLockedDroppedSubjectIds,
  effectiveSignupPriorityAt,
  isActiveSubjectDrop,
  isSubjectDropLockedByCooldown,
  remainingActiveSubjectCount,
  requiresQuarterWithdrawal,
} from "./subject-drop";
import { bySignupPriority, signupRequestGroup } from "./signup-request-groups";

describe("subject-drop domain rules", () => {
  it("computes the exact 14-day (2-week) cooldown eligibility timestamp", () => {
    expect(SUBJECT_DROP_COOLDOWN_DAYS).toBe(14);
    const approvedAt = new Date("2026-10-01T12:00:00.000Z");
    const eligibleAt = computeSubjectDropReopenEligibleAt(approvedAt);
    expect(eligibleAt.getTime() - approvedAt.getTime()).toBe(
      SUBJECT_DROP_COOLDOWN_MS,
    );
    expect(eligibleAt.toISOString()).toBe("2026-10-15T12:00:00.000Z");
  });

  it("identifies active subject drops and locks reopening/editing until the 2-week cooldown elapses", () => {
    const approvedAt = new Date("2026-10-01T12:00:00.000Z");
    const eligibleAt = computeSubjectDropReopenEligibleAt(approvedAt);
    const activeDrop = {
      kind: "SUBJECT_DROP",
      state: "APPROVED",
      subjectId: "subj-math",
      reopenEligibleAt: eligibleAt,
      reopenedAt: null,
    };

    expect(isActiveSubjectDrop(activeDrop)).toBe(true);
    expect(activeDroppedSubjectIds([activeDrop])).toEqual(["subj-math"]);

    // One millisecond before cooldown ends -> still locked for both reopen & edit
    const justBefore = new Date(eligibleAt.getTime() - 1);
    expect(canReopenSubjectDrop(activeDrop, justBefore)).toBe(false);
    expect(isSubjectDropLockedByCooldown(activeDrop, justBefore)).toBe(true);
    expect(cooldownLockedDroppedSubjectIds([activeDrop], justBefore)).toEqual([
      "subj-math",
    ]);

    // Exact cooldown boundary -> reopenable and editable (no longer cooldown-locked)
    expect(canReopenSubjectDrop(activeDrop, eligibleAt)).toBe(true);
    expect(isSubjectDropLockedByCooldown(activeDrop, eligibleAt)).toBe(false);
    expect(cooldownLockedDroppedSubjectIds([activeDrop], eligibleAt)).toEqual(
      [],
    );

    // Already reopened -> no longer active and cannot reopen again
    const reopened = { ...activeDrop, reopenedAt: eligibleAt };
    expect(isActiveSubjectDrop(reopened)).toBe(false);
    expect(activeDroppedSubjectIds([reopened])).toEqual([]);
    expect(
      canReopenSubjectDrop(reopened, new Date(eligibleAt.getTime() + 60_000)),
    ).toBe(false);

    // Non-approved or other review kinds never lock subjects
    expect(
      isActiveSubjectDrop({ ...activeDrop, state: "PENDING" }),
    ).toBe(false);
    expect(
      isActiveSubjectDrop({ ...activeDrop, state: "DENIED" }),
    ).toBe(false);
    expect(
      isActiveSubjectDrop({ ...activeDrop, kind: "STUDENT_ABORT" }),
    ).toBe(false);
  });

  it("permits dropping a subject only when at least one other non-dropped subject remains", () => {
    expect(remainingActiveSubjectCount(["math", "econ"], [])).toBe(2);
    expect(canRequestSubjectDrop(["math", "econ"], "math", [])).toBe(true);
    expect(canRequestSubjectDrop(["math", "econ"], "econ", [])).toBe(true);

    // Single-subject request must use whole-period withdrawal instead
    expect(canRequestSubjectDrop(["math", null], "math", [])).toBe(false);

    // Cannot drop the last remaining subject after the first was already dropped
    expect(canRequestSubjectDrop(["math", "econ"], "econ", ["math"])).toBe(
      false,
    );
    expect(canRequestSubjectDrop(["math", "econ"], "math", ["math"])).toBe(
      false,
    );
    expect(canRequestSubjectDrop(["math", "econ"], "physics", [])).toBe(false);
  });

  it("treats dropped subjects as covered in signupRequestGroup and resets queue priority on reopen", () => {
    expect(
      signupRequestGroup("OPEN", ["Math", "Econ"], ["Econ"], {
        droppedSubjects: ["Math"],
      }),
    ).toBe("assigned");

    // Once Math is reopened (no longer dropped), request returns to matching
    expect(
      signupRequestGroup("OPEN", ["Math", "Econ"], ["Econ"], {
        droppedSubjects: [],
      }),
    ).toBe("matching");

    // 0 active non-dropped subjects MUST NEVER be classified as assigned (#1219)
    expect(
      signupRequestGroup("OPEN", ["Math"], [], {
        droppedSubjects: ["Math"],
      }),
    ).toBe("matching");

    // requiresQuarterWithdrawal blocks recall after any assignment or approved SUBJECT_DROP (#1219)
    expect(requiresQuarterWithdrawal({ pairings: [], firstAssignedAt: null, reviews: [] })).toBe(false);
    expect(
      requiresQuarterWithdrawal({
        pairings: [],
        firstAssignedAt: new Date("2026-09-02T00:00:00.000Z"),
        reviews: [],
      }),
    ).toBe(true);
    expect(
      requiresQuarterWithdrawal({
        pairings: [],
        firstAssignedAt: null,
        reviews: [{ kind: "SUBJECT_DROP", state: "APPROVED" }],
      }),
    ).toBe(true);
    expect(
      requiresQuarterWithdrawal({
        pairings: [],
        firstAssignedAt: null,
        reviews: [{ kind: "SUBJECT_DROP", state: "DENIED" }],
      }),
    ).toBe(false);

    const t1 = new Date("2026-09-01T10:00:00.000Z");
    const t2 = new Date("2026-09-05T10:00:00.000Z");
    const t3 = new Date("2026-09-15T10:00:00.000Z");

    const earlyReopened = { id: "a", submittedAt: t1, priorityAt: t3 };
    const laterUnchanged = { id: "b", submittedAt: t2, priorityAt: null };

    expect(effectiveSignupPriorityAt(earlyReopened).toISOString()).toBe(
      t3.toISOString(),
    );
    expect(effectiveSignupPriorityAt(laterUnchanged).toISOString()).toBe(
      t2.toISOString(),
    );
    expect(
      bySignupPriority([earlyReopened, laterUnchanged]).map((r) => r.id),
    ).toEqual(["b", "a"]);
  });
});
