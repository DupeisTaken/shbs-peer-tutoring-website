import type { Session } from "next-auth";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { accountDirectoryDetails } from "./account-directory";
import { listAccountsDirectory } from "./admin/accounts-directory";
import { createCaller } from "./api/root";
import { db } from "./db";
import { ownedStudentIds } from "./student-ownership";
import { getStudentPortalSnapshot } from "./students/portal-read";
import { historicalOwners, tuteeHistoryDetails } from "./tutee-history";

const passwordHash = hashPasswordForTest("Domain3-Regression-2026!");
const verifiedAt = new Date("2026-09-01T00:00:00.000Z");

const headCaller = () =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: "reg-head", name: "Head User", email: "head@example.test" },
      role: "HEAD" as Session["role"],
      tutorId: null,
      expires: "2099-01-01T00:00:00.000Z",
    },
  });

async function seedBaseFixture() {
  await db.term.createMany({
    data: [
      {
        id: "term-past",
        schoolYear: "24-25",
        quarter: "Q3",
        name: "24-25 Q3",
        active: false,
      },
      {
        id: "term-current",
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
      },
    ],
  });
  await db.user.create({
    data: {
      id: "reg-head",
      name: "Head User",
      email: "head@example.test",
      username: "reghead",
      role: "HEAD",
      passwordHash,
      emailVerifiedAt: verifiedAt,
    },
  });
}

describe("Domain 3 merge-chain, history-ownership, and directory regressions (PostgreSQL)", () => {
  beforeEach(async () => {
    assertIsolatedTestDatabase(process.env.DATABASE_URL);
    await resetTestDatabase(db);
    await seedBaseFixture();
  });

  afterAll(async () => {
    try {
      await resetTestDatabase(db);
    } finally {
      await db.$disconnect();
    }
  });

  it("resolves 3-hop X -> Y -> Z retired StudentProfileOwnership and TutorProfileOwnership across ownership, portal, directory, and tutee roster", async () => {
    const personZ = await db.person.create({ data: { id: "person-z" } });
    await db.user.createMany({
      data: [
        {
          id: "user-x",
          name: "User X",
          email: "x@example.test",
          username: "userx",
          role: "STUDENT",
          passwordHash,
          emailVerifiedAt: verifiedAt,
          personId: personZ.id,
        },
        {
          id: "user-y",
          name: "User Y",
          email: "y@example.test",
          username: "usery",
          role: "STUDENT",
          passwordHash,
          emailVerifiedAt: verifiedAt,
          personId: personZ.id,
        },
        {
          id: "user-z",
          name: "User Z",
          email: "z@example.test",
          username: "userz",
          role: "STUDENT",
          passwordHash,
          emailVerifiedAt: verifiedAt,
          personId: personZ.id,
        },
      ],
    });
    await db.person.update({
      where: { id: personZ.id },
      data: { primaryUserId: "user-z" },
    });

    await db.tutor.create({
      data: {
        id: "tutor-x",
        englishName: "Hop Zero Tutor",
        status: "ARCHIVED",
        personId: personZ.id,
      },
    });
    await db.tutee.create({
      data: {
        id: "tutee-x",
        englishName: "Hop Zero Tutee",
        status: "INACTIVE",
        gradeLevel: "10",
        intakeTermId: "term-past",
        personId: personZ.id,
      },
    });
    await db.pairing.create({
      data: {
        id: "pairing-x",
        tutorId: "tutor-x",
        termId: "term-past",
        subject: "Calculus",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        tutees: { create: [{ tuteeId: "tutee-x" }] },
      },
    });
    await db.session.create({
      data: {
        id: "session-x",
        pairingId: "pairing-x",
        tutorId: "tutor-x",
        date: new Date("2025-02-10T07:00:00.000Z"),
        startMin: 900,
        endMin: 960,
        durationMin: 60,
        shFactor: 1,
        shCount: 1,
        month: "2025-02",
        schoolYear: "24-25",
        quarter: "Q3",
        tutorStatus: "PRESENT",
        tutees: { create: [{ tuteeId: "tutee-x", status: "PRESENT" }] },
      },
    });

    // Ownership records stay pointed at hop X (e.g. archived/imported evidence).
    await db.tutorProfileOwnership.create({
      data: { tutorId: "tutor-x", userId: "user-x" },
    });
    await db.studentProfileOwnership.create({
      data: { tuteeId: "tutee-x", userId: "user-x" },
    });

    // Execute real 3-hop retirement X -> Y -> Z so PG trigger retargets RetiredHistoryOwnership to Z.
    await db.user.update({
      where: { id: "user-x" },
      data: { mergedIntoId: "user-y", passwordHash: null },
    });
    await db.user.update({
      where: { id: "user-y" },
      data: { mergedIntoId: "user-z", passwordHash: null },
    });

    // D3-Bug 1: ownedStudentIds and getStudentPortalSnapshot must resolve X -> Z.
    expect(await ownedStudentIds(db, "user-z")).toEqual(["tutee-x"]);
    expect(await ownedStudentIds(db, "user-x")).toEqual([]);
    expect(await ownedStudentIds(db, "user-y")).toEqual([]);
    const portalZ = await getStudentPortalSnapshot(db, "user-z", { page: 0 });
    expect(portalZ.sessions.map((s) => s.session.id)).toEqual(["session-x"]);

    // D3-Bug 2: listAccountsDirectory must set hasTutorHistory & hasTuteeHistory on Z.
    const directory = await listAccountsDirectory(db, {
      id: "reg-head",
      role: "HEAD",
    });
    const rowZ = directory.rows.find((r) => r.userId === "user-z");
    expect(rowZ).toMatchObject({
      userId: "user-z",
      hasTutorHistory: true,
      hasTuteeHistory: true,
    });
    expect(directory.rows.some((r) => r.tuteeId === "tutee-x")).toBe(false);

    // D3-Bug 3: historicalOwners, tuteeHistoryDetails, and admin.tutees must resolve owner to Z.
    const owners = await historicalOwners(db, ["tutee-x"]);
    expect(owners.get("tutee-x")?.id).toBe("user-z");
    const details = await tuteeHistoryDetails(db, "tutee-x", 0);
    expect(details.owner?.id).toBe("user-z");
    const roster = await headCaller().admin.tutees({ scope: "all" });
    expect(roster.find((row) => row.id === "tutee-x")?.owner).toMatchObject({
      id: "user-z",
      username: "userz",
    });
  });

  it("enforces RetiredHistoryOwnership QUARANTINED and reassignment across ownedStudentIds, portal, directory, and tutee roster", async () => {
    await db.user.createMany({
      data: [
        {
          id: "user-m1",
          name: "Merged M1",
          email: "m1@example.test",
          username: "userm1",
          role: "STUDENT",
          passwordHash,
          emailVerifiedAt: verifiedAt,
        },
        {
          id: "user-m2",
          name: "Target M2",
          email: "m2@example.test",
          username: "userm2",
          role: "STUDENT",
          passwordHash,
          emailVerifiedAt: verifiedAt,
        },
        {
          id: "user-d",
          name: "Reassigned Reader D",
          email: "d@example.test",
          username: "userd",
          role: "STUDENT",
          passwordHash,
          emailVerifiedAt: verifiedAt,
        },
      ],
    });
    await db.tutor.create({
      data: {
        id: "tutor-m1",
        englishName: "M1 Tutor",
        status: "ARCHIVED",
      },
    });
    await db.tutee.create({
      data: {
        id: "tutee-m1",
        englishName: "M1 Tutee",
        status: "INACTIVE",
        gradeLevel: "9",
        intakeTermId: "term-past",
      },
    });
    await db.pairing.create({
      data: {
        id: "pairing-m1",
        tutorId: "tutor-m1",
        termId: "term-past",
        subject: "Physics",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 960,
        tutees: { create: [{ tuteeId: "tutee-m1" }] },
      },
    });
    await db.session.create({
      data: {
        id: "session-m1",
        pairingId: "pairing-m1",
        tutorId: "tutor-m1",
        date: new Date("2025-02-12T07:00:00.000Z"),
        startMin: 900,
        endMin: 960,
        durationMin: 60,
        shFactor: 1,
        shCount: 1,
        month: "2025-02",
        schoolYear: "24-25",
        quarter: "Q3",
        tutorStatus: "PRESENT",
        tutees: { create: [{ tuteeId: "tutee-m1", status: "PRESENT" }] },
      },
    });
    await db.tutorProfileOwnership.create({
      data: { tutorId: "tutor-m1", userId: "user-m1" },
    });
    await db.studentProfileOwnership.create({
      data: { tuteeId: "tutee-m1", userId: "user-m1" },
    });
    await db.user.update({
      where: { id: "user-m1" },
      data: { mergedIntoId: "user-m2", passwordHash: null },
    });

    // Phase A: QUARANTINED -> M2 and D both lose all access and history flags fail closed.
    await db.retiredHistoryOwnership.update({
      where: { sourceUserId: "user-m1" },
      data: { state: "QUARANTINED", readerUserId: null },
    });

    expect(await ownedStudentIds(db, "user-m2")).toEqual([]);
    expect(await ownedStudentIds(db, "user-d")).toEqual([]);
    expect(
      (await getStudentPortalSnapshot(db, "user-m2", { page: 0 })).sessions,
    ).toEqual([]);

    const quarantinedDir = await listAccountsDirectory(db, {
      id: "reg-head",
      role: "HEAD",
    });
    expect(
      quarantinedDir.rows.find((r) => r.userId === "user-m2"),
    ).toMatchObject({
      hasTutorHistory: false,
      hasTuteeHistory: false,
    });
    expect(
      quarantinedDir.rows.find((r) => r.userId === "user-d"),
    ).toMatchObject({
      hasTutorHistory: false,
      hasTuteeHistory: false,
    });

    expect((await historicalOwners(db, ["tutee-m1"])).get("tutee-m1")).toBeNull();
    expect((await tuteeHistoryDetails(db, "tutee-m1", 0)).owner).toBeNull();
    const quarantinedRoster = await headCaller().admin.tutees({ scope: "all" });
    expect(
      quarantinedRoster.find((row) => row.id === "tutee-m1")?.owner,
    ).toBeNull();

    // Phase B: Reassigned to D -> D gains ownership, portal sessions, flags, and roster owner; M2 stays false/empty.
    await db.retiredHistoryOwnership.update({
      where: { sourceUserId: "user-m1" },
      data: { state: "ASSIGNED", readerUserId: "user-d" },
    });

    expect(await ownedStudentIds(db, "user-d")).toEqual(["tutee-m1"]);
    expect(await ownedStudentIds(db, "user-m2")).toEqual([]);
    expect(
      (await getStudentPortalSnapshot(db, "user-d", { page: 0 })).sessions.map(
        (s) => s.session.id,
      ),
    ).toEqual(["session-m1"]);
    expect(
      (await getStudentPortalSnapshot(db, "user-m2", { page: 0 })).sessions,
    ).toEqual([]);

    const reassignedDir = await listAccountsDirectory(db, {
      id: "reg-head",
      role: "HEAD",
    });
    expect(
      reassignedDir.rows.find((r) => r.userId === "user-d"),
    ).toMatchObject({
      hasTutorHistory: true,
      hasTuteeHistory: true,
    });
    expect(
      reassignedDir.rows.find((r) => r.userId === "user-m2"),
    ).toMatchObject({
      hasTutorHistory: false,
      hasTuteeHistory: false,
    });

    expect(
      (await historicalOwners(db, ["tutee-m1"])).get("tutee-m1")?.id,
    ).toBe("user-d");
    expect((await tuteeHistoryDetails(db, "tutee-m1", 0)).owner?.id).toBe(
      "user-d",
    );
    const reassignedRoster = await headCaller().admin.tutees({ scope: "all" });
    expect(
      reassignedRoster.find((row) => row.id === "tutee-m1")?.owner,
    ).toMatchObject({
      id: "user-d",
      username: "userd",
    });
  });

  it("includes cross-Person retained TutorDirectorySource under its live owner without duplicating or leaking onto unrelated Person groups", async () => {
    const personOwner = await db.person.create({
      data: { id: "person-owner" },
    });
    const personOther = await db.person.create({
      data: { id: "person-other" },
    });

    await db.tutor.createMany({
      data: [
        {
          id: "tutor-direct",
          englishName: "Direct Tutor",
          status: "ACTIVE",
          personId: personOwner.id,
        },
        {
          id: "tutor-same-person",
          englishName: "Same Person Archive",
          status: "ARCHIVED",
          personId: personOwner.id,
        },
        {
          id: "tutor-cross-direct-owner",
          englishName: "Cross Person Archive",
          status: "ARCHIVED",
          personId: personOther.id,
        },
        {
          id: "tutor-cross-retired-owner",
          englishName: "Cross Person Retired Archive",
          status: "ARCHIVED",
          personId: personOther.id,
        },
        {
          id: "tutor-unowned-other",
          englishName: "Unowned Other Group Tutor",
          status: "ACTIVE",
          personId: personOther.id,
        },
      ],
    });
    await db.tutee.create({
      data: {
        id: "tutee-other-anchor",
        englishName: "Other Group Anchor Tutee",
        status: "INACTIVE",
        intakeTermId: "term-past",
        personId: personOther.id,
      },
    });
    await db.user.createMany({
      data: [
        {
          id: "owner-live",
          name: "Owner Live",
          email: "owner@example.test",
          username: "ownerlive",
          role: "TUTOR",
          tutorId: "tutor-direct",
          passwordHash,
          emailVerifiedAt: verifiedAt,
          personId: personOwner.id,
        },
        {
          id: "owner-retired",
          name: "Owner Retired",
          email: "owner-retired@example.test",
          username: "ownerretired",
          role: "TUTOR",
          passwordHash,
          emailVerifiedAt: verifiedAt,
          personId: personOwner.id,
        },
      ],
    });
    await db.person.update({
      where: { id: personOwner.id },
      data: { primaryUserId: "owner-live" },
    });
    await db.tutorProfileOwnership.createMany({
      data: [
        { tutorId: "tutor-same-person", userId: "owner-live" },
        { tutorId: "tutor-cross-direct-owner", userId: "owner-live" },
        { tutorId: "tutor-cross-retired-owner", userId: "owner-retired" },
      ],
    });
    await db.user.update({
      where: { id: "owner-retired" },
      data: { mergedIntoId: "owner-live", passwordHash: null },
    });

    const directory = await listAccountsDirectory(db, {
      id: "reg-head",
      role: "HEAD",
    });
    const ownerRow = directory.rows.find((r) => r.userId === "owner-live")!;
    const otherRow = directory.rows.find(
      (r) => r.personId === personOther.id,
    )!;
    const ownerDetails = await accountDirectoryDetails(db, {
      userId: "owner-live",
    });

    const ownerDestinationIds = ownerRow.tutorDestinations.map(
      (d) => d.tutorId,
    );
    expect([...ownerDestinationIds].sort()).toEqual([
      "tutor-cross-direct-owner",
      "tutor-cross-retired-owner",
      "tutor-direct",
      "tutor-same-person",
    ]);
    // Verify no duplicate destination entries.
    expect(new Set(ownerDestinationIds).size).toBe(ownerDestinationIds.length);

    // Unrelated Person group must keep its own unowned tutor and must NOT receive
    // archives retained by owner-live/owner-retired.
    expect(otherRow.tutorDestinations.map((d) => d.tutorId)).toEqual([
      "tutor-unowned-other",
    ]);

    // Parity with accountDirectoryDetails.retained.
    expect(
      ownerDetails.retained
        .filter((p) => p.kind === "TUTOR")
        .map((p) => p.id)
        .sort(),
    ).toEqual([
      "tutor-cross-direct-owner",
      "tutor-cross-retired-owner",
      "tutor-same-person",
    ]);
  });
});
