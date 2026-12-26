import type { Session } from "next-auth";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { db } from "~/server/db";
import { lockPlannedRoomSchedule } from "~/server/room-bookings";
import { lockSessionPlanning } from "~/server/session-planning";
import { lockEntity } from "~/server/transactions";
import { resetTestDatabase } from "~/test/db-reset";

function makeSession(
  id: string,
  role: Session["role"],
  name: string,
  email: string,
  tutorId: string | null = null,
): Session {
  return {
    user: { id, name, email },
    role,
    tutorId,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

const adminSession = makeSession(
  "admin-mut-user",
  "ADMIN",
  "Admin Tester",
  "admin-mut@example.test",
);
const coordinatorSession = makeSession(
  "coord-mut-user",
  "COORDINATOR",
  "Coordinator Tester",
  "coord-mut@example.test",
);
const viewerSession = makeSession(
  "viewer-mut-user",
  "VIEWER",
  "Viewer Tester",
  "viewer-mut@example.test",
);
const tutorSession = makeSession(
  "tutor-mut-user",
  "TUTOR",
  "Tutor Tester",
  "tutor-mut@example.test",
);

const callerFor = (session: Session) =>
  createCaller({ db, session, headers: new Headers() });

beforeEach(async () => {
  await resetTestDatabase(db);
  await db.user.createMany({
    data: [
      {
        id: adminSession.user.id,
        name: adminSession.user.name,
        email: adminSession.user.email!,
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
      {
        id: coordinatorSession.user.id,
        name: coordinatorSession.user.name,
        email: coordinatorSession.user.email!,
        role: "COORDINATOR",
        emailVerifiedAt: new Date(),
      },
      {
        id: viewerSession.user.id,
        name: viewerSession.user.name,
        email: viewerSession.user.email!,
        role: "VIEWER",
        emailVerifiedAt: new Date(),
      },
      {
        id: tutorSession.user.id,
        name: tutorSession.user.name,
        email: tutorSession.user.email!,
        role: "TUTOR",
        emailVerifiedAt: new Date(),
      },
    ],
  });
});

afterAll(async () => {
  await db.$disconnect();
});

describe("admin mutations", () => {
  it("requeueTutorTutees detaches active-term tutees, sets ACTIVE tutees to PENDING, and preserves inactive-term pairings", async () => {
    const [
      activeTerm,
      pastTerm,
      tutor,
      otherTutor,
      activeTutee,
      multiTutorTutee,
      inactiveTutee,
      pastTutee,
    ] = await Promise.all([
      db.term.create({
        data: {
          schoolYear: "25-26",
          quarter: "Q3",
          name: "25-26 Q3",
          active: true,
        },
      }),
      db.term.create({
        data: {
          schoolYear: "25-26",
          quarter: "Q2",
          name: "25-26 Q2",
          active: false,
        },
      }),
      db.tutor.create({
        data: { englishName: "Opted Out Tutor", status: "OPTED_OUT" },
      }),
      db.tutor.create({
        data: { englishName: "Surviving Active Tutor", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Active Learner", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Multi-Tutor Active Learner", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Already Inactive Learner", status: "INACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Past Term Learner", status: "ACTIVE" },
      }),
    ]);

    const [activePairing, survivingPairing, pastPairing] = await Promise.all([
      db.pairing.create({
        data: {
          tutorId: tutor.id,
          termId: activeTerm.id,
          subject: "Calculus",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 960,
          scheduleConfirmed: true,
          tutees: {
            create: [
              { tuteeId: activeTutee.id },
              { tuteeId: multiTutorTutee.id },
              { tuteeId: inactiveTutee.id },
            ],
          },
        },
      }),
      db.pairing.create({
        data: {
          tutorId: otherTutor.id,
          termId: activeTerm.id,
          subject: "Physics",
          dayOfWeek: 3,
          startMin: 900,
          endMin: 960,
          scheduleConfirmed: true,
          tutees: {
            create: [{ tuteeId: multiTutorTutee.id }],
          },
        },
      }),
      db.pairing.create({
        data: {
          tutorId: tutor.id,
          termId: pastTerm.id,
          subject: "Algebra",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 960,
          scheduleConfirmed: true,
          tutees: {
            create: [{ tuteeId: pastTutee.id }],
          },
        },
      }),
    ]);

    // Non-elevated users are rejected; coordinators are queued for approval.
    await expect(
      callerFor(tutorSession).admin.requeueTutorTutees({ tutorId: tutor.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      callerFor(coordinatorSession).admin.requeueTutorTutees({
        tutorId: tutor.id,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Only the stranded ACTIVE learner transitions ACTIVE -> PENDING (#1036);
    // the INACTIVE learner and the multi-tutor learner with a surviving eligible
    // tutor stay untouched and are not counted in `requeued`.
    const result = await callerFor(adminSession).admin.requeueTutorTutees({
      tutorId: tutor.id,
    });
    expect(result).toEqual({ ok: true, requeued: 1 });

    expect(
      await db.pairingTutee.count({ where: { pairingId: activePairing.id } }),
    ).toBe(0);
    expect(
      await db.pairingTutee.count({ where: { pairingId: survivingPairing.id } }),
    ).toBe(1);
    expect(
      await db.pairingTutee.count({ where: { pairingId: pastPairing.id } }),
    ).toBe(1);

    const [reloadedActive, reloadedMulti, reloadedInactive, reloadedPast] =
      await Promise.all([
        db.tutee.findUniqueOrThrow({ where: { id: activeTutee.id } }),
        db.tutee.findUniqueOrThrow({ where: { id: multiTutorTutee.id } }),
        db.tutee.findUniqueOrThrow({ where: { id: inactiveTutee.id } }),
        db.tutee.findUniqueOrThrow({ where: { id: pastTutee.id } }),
      ]);
    expect(reloadedActive.status).toBe("PENDING");
    expect(reloadedMulti.status).toBe("ACTIVE");
    expect(reloadedInactive.status).toBe("INACTIVE");
    expect(reloadedPast.status).toBe("ACTIVE");

    // Re-running after detachment is a clean 0-count no-op.
    await expect(
      callerFor(adminSession).admin.requeueTutorTutees({ tutorId: tutor.id }),
    ).resolves.toEqual({ ok: true, requeued: 0 });
  });

  it("deletePolicyLocale archives and removes non-default locales while blocking en removal, and policyArchives lists history newest-first", async () => {
    await db.policyDocument.createMany({
      data: [
        {
          slug: "tutee-policy",
          locale: "en",
          title: "Tutee Handbook",
          body: "English handbook body",
          version: "v1",
        },
        {
          slug: "tutee-policy",
          locale: "zh",
          title: "学生手册",
          body: "中文手册内容",
          version: "v1",
        },
      ],
    });
    const [enDoc, zhDoc] = await Promise.all([
      db.policyDocument.findUniqueOrThrow({
        where: { slug_locale: { slug: "tutee-policy", locale: "en" } },
      }),
      db.policyDocument.findUniqueOrThrow({
        where: { slug_locale: { slug: "tutee-policy", locale: "zh" } },
      }),
    ]);
    await db.policyArchive.create({
      data: {
        slug: "tutor-policy",
        locale: "en",
        title: "Old Tutor Policy",
        body: "Older copy",
        version: "v0",
        archivedByName: "Earlier Admin",
        archivedAt: new Date("2025-01-01T00:00:00.000Z"),
      },
    });

    await expect(
      callerFor(adminSession).admin.deletePolicyLocale({
        slug: "tutee-policy",
        locale: "en",
        expectedUpdatedAt: enDoc.updatedAt,
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "The default language can't be removed.",
    });

    await expect(
      callerFor(adminSession).admin.deletePolicyLocale({
        slug: "tutee-policy",
        locale: "zh",
        expectedUpdatedAt: zhDoc.updatedAt,
      }),
    ).resolves.toEqual({ ok: true });

    expect(
      await db.policyDocument.findUnique({
        where: { slug_locale: { slug: "tutee-policy", locale: "zh" } },
      }),
    ).toBeNull();

    // Removing a missing or already-deleted locale rejects with CONFLICT without duplicating archives.
    await expect(
      callerFor(adminSession).admin.deletePolicyLocale({
        slug: "tutee-policy",
        locale: "fr",
        expectedUpdatedAt: zhDoc.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      callerFor(adminSession).admin.deletePolicyLocale({
        slug: "tutee-policy",
        locale: "zh",
        expectedUpdatedAt: zhDoc.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const archives = await callerFor(adminSession).admin.policyArchives();
    expect(archives).toHaveLength(2);
    expect(archives[0]).toMatchObject({
      slug: "tutee-policy",
      locale: "zh",
      title: "学生手册",
      body: "中文手册内容",
      version: "v1",
      archivedByName: "Admin Tester",
    });
    expect(archives[1]).toMatchObject({
      slug: "tutor-policy",
      locale: "en",
    });

    // Viewer can read policyArchives; regular tutor cannot.
    const viewerArchives = await callerFor(viewerSession).admin.policyArchives();
    expect(viewerArchives).toHaveLength(2);
    await expect(
      callerFor(tutorSession).admin.policyArchives(),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("upsertPolicy and deletePolicyLocale validate slugs and body bounds, enforce optimistic concurrency, and recheck live actor state", async () => {
    const admin = callerFor(adminSession);

    // Reject unknown slugs, whitespace-only bodies, and oversized bodies.
    await expect(
      admin.admin.upsertPolicy({
        slug: "unknown-policy" as "tutee-policy",
        locale: "en",
        title: "Invalid",
        body: "Body",
        expectedUpdatedAt: null,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin.admin.upsertPolicy({
        slug: "tutee-policy",
        locale: "en",
        title: "Blank body",
        body: "   \n\t  ",
        expectedUpdatedAt: null,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin.admin.upsertPolicy({
        slug: "tutee-policy",
        locale: "en",
        title: "Oversized body",
        body: "x".repeat(100_001),
        expectedUpdatedAt: null,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Create with expectedUpdatedAt: null preserves intentional Markdown whitespace.
    const markdownBody = "    code block\n\n# Tutee Handbook\n";
    const created = await admin.admin.upsertPolicy({
      slug: "tutee-policy",
      locale: "en",
      title: "Tutee Handbook",
      version: "v1",
      body: markdownBody,
      expectedUpdatedAt: null,
    });
    expect(created.body).toBe(markdownBody);

    // Concurrent create with expectedUpdatedAt: null now fails with CONFLICT.
    await expect(
      admin.admin.upsertPolicy({
        slug: "tutee-policy",
        locale: "en",
        title: "Competing create",
        body: "Other copy",
        expectedUpdatedAt: null,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Rename admin in DB while keeping stale session name to verify fresh actor identity.
    await db.user.update({
      where: { id: adminSession.user.id },
      data: { name: "Renamed Admin" },
    });
    const staleTimestamp = new Date(created.updatedAt.getTime() - 1_000);
    await expect(
      admin.admin.upsertPolicy({
        slug: "tutee-policy",
        locale: "en",
        title: "Stale edit",
        body: "Should fail",
        expectedUpdatedAt: staleTimestamp,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const updated = await admin.admin.upsertPolicy({
      slug: "tutee-policy",
      locale: "en",
      title: "Tutee Handbook v2",
      version: "v2",
      body: "Updated handbook copy",
      expectedUpdatedAt: created.updatedAt,
    });
    const afterUpdateArchives = await db.policyArchive.findMany({
      where: { slug: "tutee-policy", locale: "en" },
    });
    expect(afterUpdateArchives).toHaveLength(1);
    expect(afterUpdateArchives[0]?.archivedByName).toBe("Renamed Admin");

    // Stale delete fails with CONFLICT; matching updatedAt succeeds with fresh actor name.
    const zhCreated = await admin.admin.upsertPolicy({
      slug: "tutee-policy",
      locale: "zh",
      title: "学生手册",
      version: "v2",
      body: "中文正文",
      expectedUpdatedAt: null,
    });
    await expect(
      admin.admin.deletePolicyLocale({
        slug: "tutee-policy",
        locale: "zh",
        expectedUpdatedAt: new Date(zhCreated.updatedAt.getTime() - 1_000),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Demoted (even mid-flight to COORDINATOR), suspended, merged, or recovery-voided actors
    // are rejected under lockUsernameNamespace + User FOR SHARE even after passing middleware.
    // Use a dedicated fresh admin row per case so irreversible SQL triggers (mergedIntoId,
    // recoveryVoidedAt) are never reverted.
    const targetUser = await db.user.create({
      data: {
        id: "merge-target-admin",
        name: "Merge Target",
        email: "merge-target-admin@example.test",
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
    });
    const revocationCases = [
      { key: "coordinator", data: { role: "COORDINATOR" as const } },
      { key: "viewer", data: { role: "VIEWER" as const } },
      { key: "suspended", data: { suspendedAt: new Date() } },
      { key: "merged", data: { mergedIntoId: targetUser.id } },
      { key: "voided", data: { recoveryVoidedAt: new Date() } },
    ] as const;
    for (const revocation of revocationCases) {
      const raceAdminId = `race-admin-${revocation.key}`;
      const raceAdminEmail = `${raceAdminId}@example.test`;
      await db.user.create({
        data: {
          id: raceAdminId,
          name: `Race Admin ${revocation.key}`,
          email: raceAdminEmail,
          role: "ADMIN",
          emailVerifiedAt: new Date(),
        },
      });
      const raceCaller = callerFor(
        makeSession(
          raceAdminId,
          "ADMIN",
          `Race Admin ${revocation.key}`,
          raceAdminEmail,
        ),
      );
      // Hold lockUsernameNamespace while both mutations enter, then mutate the actor before releasing.
      let releaseBarrier!: () => void;
      let lockedBarrier!: () => void;
      const barrierLocked = new Promise<void>((resolve) => {
        lockedBarrier = resolve;
      });
      const barrierRelease = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      let blockerPid!: number;
      const blocker = db
        .$transaction(
          async (tx) => {
            const [backend] = await tx.$queryRaw<
              { pid: number }[]
            >`SELECT pg_backend_pid() AS pid`;
            blockerPid = backend!.pid;
            await lockUsernameNamespace(tx);
            lockedBarrier();
            await barrierRelease;
            await tx.user.update({
              where: { id: raceAdminId },
              data: revocation.data,
            });
          },
          { timeout: 10_000 },
        )
        .then(
          () => ({ status: "fulfilled" as const }),
          (reason: unknown) => {
            lockedBarrier();
            return { status: "rejected" as const, reason };
          },
        );
      await barrierLocked;
      const pendingUpsert = raceCaller.admin
        .upsertPolicy({
          slug: "tutee-policy",
          locale: "en",
          title: "Unauthorized edit",
          body: "Must not apply",
          expectedUpdatedAt: updated.updatedAt,
        })
        .then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        );
      const pendingDelete = raceCaller.admin
        .deletePolicyLocale({
          slug: "tutee-policy",
          locale: "zh",
          expectedUpdatedAt: zhCreated.updatedAt,
        })
        .then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        );
      let observed = false;
      try {
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
          const rows = await db.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
              AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))`;
          if ((rows[0]?.waiting ?? 0) >= 2) {
            observed = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        releaseBarrier();
      }
      expect(await blocker).toMatchObject({ status: "fulfilled" });
      expect(observed).toBe(true);
      expect(await pendingUpsert).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
      expect(await pendingDelete).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
    }

    // Rename admin again and verify deletePolicyLocale records fresh actor name.
    await db.user.update({
      where: { id: adminSession.user.id },
      data: {
        name: "Restored Admin",
      },
    });
    await expect(
      admin.admin.deletePolicyLocale({
        slug: "tutee-policy",
        locale: "zh",
        expectedUpdatedAt: zhCreated.updatedAt,
      }),
    ).resolves.toEqual({ ok: true });
    const zhArchive = await db.policyArchive.findFirstOrThrow({
      where: { slug: "tutee-policy", locale: "zh" },
    });
    expect(zhArchive.archivedByName).toBe("Restored Admin");

    // Coordinator proposals also enforce expectedUpdatedAt at proposal capture.
    const coordinator = callerFor(coordinatorSession);
    await expect(
      coordinator.admin.upsertPolicy({
        slug: "tutee-policy",
        locale: "en",
        title: "Stale proposal",
        body: "Should reject stale timestamp",
        expectedUpdatedAt: staleTimestamp,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      coordinator.admin.upsertPolicy({
        slug: "tutee-policy",
        locale: "en",
        title: "Current proposal",
        body: "Queued against current revision",
        expectedUpdatedAt: updated.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(
      await db.approvalRequest.count({
        where: { operation: "admin.upsertPolicy", state: "PENDING" },
      }),
    ).toBe(1);
  });

  it("replays Coordinator policy create, update, and delete approvals through approval.decide with SuperJSON expectedUpdatedAt and drift rejection", async () => {
    const admin = callerFor(adminSession);
    const coordinator = callerFor(coordinatorSession);

    // 1. Coordinator proposes creating a new policy (expectedUpdatedAt: null); Admin approves replay.
    await expect(
      coordinator.admin.upsertPolicy({
        slug: "tutor-policy",
        locale: "en",
        title: "Tutor Handbook v1",
        version: "v1",
        body: "Initial tutor handbook body",
        expectedUpdatedAt: null,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const createReq = await db.approvalRequest.findFirstOrThrow({
      where: { operation: "admin.upsertPolicy", state: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    await admin.approval.decide({
      id: createReq.id,
      approve: true,
      note: "Approve initial tutor policy publication",
    });
    const createdDoc = await db.policyDocument.findUniqueOrThrow({
      where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
    });
    expect(createdDoc).toMatchObject({
      title: "Tutor Handbook v1",
      body: "Initial tutor handbook body",
      version: "v1",
      updatedById: adminSession.user.id,
    });

    // 2. Coordinator proposes updating the policy with Date expectedUpdatedAt; Admin approves replay.
    await expect(
      coordinator.admin.upsertPolicy({
        slug: "tutor-policy",
        locale: "en",
        title: "Tutor Handbook v2",
        version: "v2",
        body: "Updated tutor handbook body",
        expectedUpdatedAt: createdDoc.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const updateReq = await db.approvalRequest.findFirstOrThrow({
      where: { operation: "admin.upsertPolicy", state: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    await admin.approval.decide({
      id: updateReq.id,
      approve: true,
      note: "Approve tutor policy update",
    });
    const updatedDoc = await db.policyDocument.findUniqueOrThrow({
      where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
    });
    expect(updatedDoc).toMatchObject({
      title: "Tutor Handbook v2",
      body: "Updated tutor handbook body",
      version: "v2",
    });
    expect(
      await db.policyArchive.count({
        where: { slug: "tutor-policy", locale: "en", title: "Tutor Handbook v1" },
      }),
    ).toBe(1);

    // 3. Drift rejection on upsertPolicy replay: concurrent Admin edit invalidates pending proposal.
    await expect(
      coordinator.admin.upsertPolicy({
        slug: "tutor-policy",
        locale: "en",
        title: "Stale Coordinator Update",
        version: "v3-coord",
        body: "Should be rejected on drift",
        expectedUpdatedAt: updatedDoc.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const driftedUpdateReq = await db.approvalRequest.findFirstOrThrow({
      where: { operation: "admin.upsertPolicy", state: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    await admin.admin.upsertPolicy({
      slug: "tutor-policy",
      locale: "en",
      title: "Direct Admin Edit",
      version: "v3-admin",
      body: "Direct admin override",
      expectedUpdatedAt: updatedDoc.updatedAt,
    });
    await expect(
      admin.approval.decide({
        id: driftedUpdateReq.id,
        approve: true,
        note: "Attempt replay after drift",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (
        await db.policyDocument.findUniqueOrThrow({
          where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
        })
      ).title,
    ).toBe("Direct Admin Edit");

    // 4. Coordinator proposes deleting a non-default locale; Admin approves replay.
    const zhDoc = await admin.admin.upsertPolicy({
      slug: "tutor-policy",
      locale: "zh",
      title: "辅导伙伴手册",
      version: "v1",
      body: "中文辅导手册",
      expectedUpdatedAt: null,
    });
    await expect(
      coordinator.admin.deletePolicyLocale({
        slug: "tutor-policy",
        locale: "zh",
        expectedUpdatedAt: zhDoc.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const deleteReq = await db.approvalRequest.findFirstOrThrow({
      where: { operation: "admin.deletePolicyLocale", state: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    await admin.approval.decide({
      id: deleteReq.id,
      approve: true,
      note: "Approve zh locale removal",
    });
    expect(
      await db.policyDocument.findUnique({
        where: { slug_locale: { slug: "tutor-policy", locale: "zh" } },
      }),
    ).toBeNull();
    expect(
      await db.policyArchive.count({
        where: { slug: "tutor-policy", locale: "zh", title: "辅导伙伴手册" },
      }),
    ).toBe(1);

    // 5. Drift rejection on deletePolicyLocale replay: concurrent Admin edit blocks stale delete.
    const frDoc = await admin.admin.upsertPolicy({
      slug: "tutor-policy",
      locale: "fr",
      title: "Manuel v1",
      version: "v1",
      body: "Contenu initial",
      expectedUpdatedAt: null,
    });
    await expect(
      coordinator.admin.deletePolicyLocale({
        slug: "tutor-policy",
        locale: "fr",
        expectedUpdatedAt: frDoc.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const driftedDeleteReq = await db.approvalRequest.findFirstOrThrow({
      where: { operation: "admin.deletePolicyLocale", state: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    await admin.admin.upsertPolicy({
      slug: "tutor-policy",
      locale: "fr",
      title: "Manuel v2",
      version: "v2",
      body: "Contenu mis à jour",
      expectedUpdatedAt: frDoc.updatedAt,
    });
    await expect(
      admin.approval.decide({
        id: driftedDeleteReq.id,
        approve: true,
        note: "Attempt stale delete replay after drift",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (
        await db.policyDocument.findUniqueOrThrow({
          where: { slug_locale: { slug: "tutor-policy", locale: "fr" } },
        })
      ).title,
    ).toBe("Manuel v2");
  });

  it("createSubjectLevel, deleteSubject, and courseGroups manage the subject catalogue", async () => {
    const standard = await callerFor(adminSession).admin.createSubjectLevel({
      name: "Standard",
      rank: 1,
    });
    expect(standard.prefix).toBe("");
    expect(standard.apScored).toBe(false);

    const ap = await callerFor(adminSession).admin.createSubjectLevel({
      name: "AP",
      rank: 2,
      apScored: true,
    });
    expect(ap.prefix).toBe("AP");
    expect(ap.apScored).toBe(true);

    const honors = await callerFor(adminSession).admin.createSubjectLevel({
      name: "Honors",
      prefix: "Hon.",
      rank: 3,
    });
    expect(honors.prefix).toBe("Hon.");

    const [groupB, groupA] = await Promise.all([
      db.courseGroup.create({ data: { name: "Physics", rank: 2 } }),
      db.courseGroup.create({ data: { name: "Mathematics", rank: 1 } }),
    ]);
    const [apMath, stdMath] = await Promise.all([
      db.subject.create({
        data: {
          name: "AP Calculus",
          baseName: "Calculus",
          groupId: groupA.id,
          levelId: ap.id,
          active: true,
        },
      }),
      db.subject.create({
        data: {
          name: "Calculus",
          baseName: "Calculus",
          groupId: groupA.id,
          levelId: standard.id,
          active: true,
        },
      }),
    ]);

    const groups = await callerFor(viewerSession).admin.courseGroups();
    expect(groups.map((g) => g.name)).toEqual(["Mathematics", "Physics"]);
    expect(groups[0]?.subjects.map((s) => s.id)).toEqual([stdMath.id, apMath.id]);
    expect(groups[1]?.id).toBe(groupB.id);

    // deleteSubject soft-archives the subject rather than deleting the row.
    const archived = await callerFor(adminSession).admin.deleteSubject({
      id: apMath.id,
    });
    expect(archived.active).toBe(false);
    const persisted = await db.subject.findUniqueOrThrow({
      where: { id: apMath.id },
    });
    expect(persisted.active).toBe(false);
  });

  it("createTimeSlot validates range ordering and creates active slots", async () => {
    const equalError = await callerFor(adminSession)
      .admin.createTimeSlot({
        label: "Invalid Equal",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 900,
      })
      .catch((error: unknown) => error);
    expect(equalError).toMatchObject({ code: "BAD_REQUEST" });
    expect((equalError as Error).message).toContain("End must be after start.");

    const reversedError = await callerFor(adminSession)
      .admin.createTimeSlot({
        label: "Invalid Reversed",
        dayOfWeek: 1,
        startMin: 960,
        endMin: 900,
      })
      .catch((error: unknown) => error);
    expect(reversedError).toMatchObject({ code: "BAD_REQUEST" });
    expect((reversedError as Error).message).toContain(
      "End must be after start.",
    );

    const slot = await callerFor(adminSession).admin.createTimeSlot({
      label: "Mon Afternoon",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 990,
    });
    expect(slot).toMatchObject({
      label: "Mon Afternoon",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 990,
      active: true,
    });
  });

  it("updateAnnouncement updates title, body, pinned, and active state", async () => {
    const created = await db.announcement.create({
      data: {
        title: "Initial Notice",
        body: "Original body",
        pinned: false,
        active: true,
        createdById: adminSession.user.id,
      },
    });

    const updated = await callerFor(adminSession).admin.updateAnnouncement({
      id: created.id,
      title: "Updated Notice",
      body: "Revised body",
      pinned: true,
      active: false,
    });
    expect(updated).toMatchObject({
      id: created.id,
      title: "Updated Notice",
      body: "Revised body",
      pinned: true,
      active: false,
    });
  });
});

describe("admin management queries & viewer masking", () => {
  it("tutorRequests returns pending requests with affected-tutee counts, approvability, and viewer masking", async () => {
    const [term, tutorOptOut, tutorReentry, tutee1, tutee2] = await Promise.all([
      db.term.create({
        data: {
          schoolYear: "25-26",
          quarter: "Q3",
          name: "25-26 Q3",
          active: true,
        },
      }),
      db.tutor.create({
        data: {
          englishName: "Leaving Tutor",
          email: "leaving@example.test",
          status: "ACTIVE",
        },
      }),
      db.tutor.create({
        data: {
          englishName: "Returning Tutor",
          email: "returning@example.test",
          status: "OPTED_OUT",
        },
      }),
      db.tutee.create({ data: { englishName: "Student One" } }),
      db.tutee.create({ data: { englishName: "Student Two" } }),
    ]);

    await db.pairing.create({
      data: {
        tutorId: tutorOptOut.id,
        termId: term.id,
        subject: "Biology",
        dayOfWeek: 3,
        startMin: 900,
        endMin: 960,
        scheduleConfirmed: true,
        tutees: {
          create: [{ tuteeId: tutee1.id }, { tuteeId: tutee2.id }],
        },
      },
    });

    await db.tutorStatusRequest.create({
      data: {
        tutorId: tutorOptOut.id,
        kind: "OPT_OUT",
        state: "PENDING",
        reason: "Heavy exam schedule",
        eligibleAt: new Date(Date.now() + 7 * 86_400_000),
        createdAt: new Date("2026-03-01T10:00:00.000Z"),
      },
    });
    await db.tutorStatusRequest.create({
      data: {
        tutorId: tutorReentry.id,
        kind: "REENTRY",
        state: "PENDING",
        reason: "Schedule cleared up",
        eligibleAt: null,
        createdAt: new Date("2026-03-02T10:00:00.000Z"),
      },
    });
    // Non-PENDING requests must be excluded.
    await db.tutorStatusRequest.create({
      data: {
        tutorId: tutorReentry.id,
        kind: "OPT_OUT",
        state: "APPROVED",
        reason: "Old approval",
      },
    });

    const staffView = await callerFor(adminSession).admin.tutorRequests();
    expect(staffView).toHaveLength(2);
    expect(staffView[0]).toMatchObject({
      kind: "OPT_OUT",
      reason: "Heavy exam schedule",
      approvable: false,
      affectedTutees: 2,
      tutor: { englishName: "Leaving Tutor", email: "leaving@example.test" },
    });
    expect(staffView[1]).toMatchObject({
      kind: "REENTRY",
      reason: "Schedule cleared up",
      approvable: true,
      affectedTutees: 0,
    });

    const viewerView = await callerFor(viewerSession).admin.tutorRequests();
    expect(viewerView).toHaveLength(2);
    expect(viewerView[0]?.reason).toBeNull();
    expect(viewerView[0]?.tutor.email).toBeNull();
    expect(viewerView[1]?.reason).toBeNull();
  });

  it("tuteeRemovalRequests splits pending opt-outs and finalized removals, finalizes due opt-outs, and masks reasons for VIEWER", async () => {
    const [term, tutor, pendingTutee, dueTutee, punishedTutee] =
      await Promise.all([
        db.term.create({
          data: {
            schoolYear: "25-26",
            quarter: "Q3",
            name: "25-26 Q3",
            active: true,
          },
        }),
        db.tutor.create({ data: { englishName: "Relay Tutor" } }),
        db.tutee.create({
          data: { englishName: "Still Waiting Tutee", status: "ACTIVE" },
        }),
        db.tutee.create({
          data: { englishName: "Due OptOut Tutee", status: "ACTIVE" },
        }),
        db.tutee.create({
          data: { englishName: "Punished Tutee", status: "INACTIVE" },
        }),
      ]);

    const pairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: term.id,
        subject: "Chemistry",
        dayOfWeek: 4,
        startMin: 900,
        endMin: 960,
        scheduleConfirmed: true,
        tutees: {
          create: [{ tuteeId: pendingTutee.id }, { tuteeId: dueTutee.id }],
        },
      },
    });

    await db.tuteeRemovalRequest.createMany({
      data: [
        {
          tuteeId: pendingTutee.id,
          kind: "VOLUNTARY",
          state: "PENDING",
          pairingId: pairing.id,
          requestedByTutorId: tutor.id,
          reason: "Switching clubs",
          eligibleAt: new Date(Date.now() + 3 * 86_400_000),
        },
        {
          tuteeId: dueTutee.id,
          kind: "VOLUNTARY",
          state: "PENDING",
          pairingId: pairing.id,
          requestedByTutorId: tutor.id,
          reason: "Cooldown elapsed",
          eligibleAt: new Date(Date.now() - 60_000),
        },
        {
          tuteeId: punishedTutee.id,
          kind: "PUNISHMENT",
          state: "APPROVED",
          reason: "Two valid red cards",
          removedPeriodKey: "25-26 Q3",
          resolvedAt: new Date("2026-03-05T00:00:00.000Z"),
        },
      ],
    });

    const staffView = await callerFor(adminSession).admin.tuteeRemovalRequests();
    expect(staffView.pendingOptOuts).toHaveLength(1);
    expect(staffView.pendingOptOuts[0]).toMatchObject({
      reason: "Switching clubs",
      tutorName: "Relay Tutor",
      subject: "Chemistry",
      tutee: { id: pendingTutee.id, englishName: "Still Waiting Tutee" },
    });

    // Both the already-approved punishment removal and the auto-finalized due opt-out appear.
    expect(staffView.finalized).toHaveLength(2);
    expect(
      staffView.finalized.some(
        (r) => r.tutee.id === dueTutee.id && r.kind === "VOLUNTARY",
      ),
    ).toBe(true);
    expect(
      staffView.finalized.some(
        (r) =>
          r.tutee.id === punishedTutee.id &&
          r.kind === "PUNISHMENT" &&
          r.reason === "Two valid red cards",
      ),
    ).toBe(true);

    const viewerView =
      await callerFor(viewerSession).admin.tuteeRemovalRequests();
    expect(viewerView.pendingOptOuts[0]?.reason).toBeNull();
    expect(viewerView.finalized.every((r) => r.reason === null)).toBe(true);
  });

  it("disciplinaryCards returns cards with relations and masks reason/reviewNote for VIEWER", async () => {
    const [tutor, tutee] = await Promise.all([
      db.tutor.create({ data: { englishName: "Card Tutor" } }),
      db.tutee.create({ data: { englishName: "Card Tutee" } }),
    ]);

    await db.disciplinaryCard.createMany({
      data: [
        {
          tuteeId: tutee.id,
          color: "YELLOW",
          source: "TUTOR",
          reason: "Arrived 20 minutes late",
          reviewStatus: "PENDING",
          issuedByTutorId: tutor.id,
        },
        {
          tuteeId: tutee.id,
          color: "RED",
          source: "AUTO",
          reason: "Unexcused absence",
          reviewStatus: "VALID",
          reviewNote: "Confirmed with attendance log",
        },
      ],
    });

    const staffCards = await callerFor(adminSession).admin.disciplinaryCards();
    expect(staffCards).toHaveLength(2);
    expect(staffCards[0]).toMatchObject({
      color: "YELLOW",
      reviewStatus: "PENDING",
      reason: "Arrived 20 minutes late",
      issuedByTutor: { englishName: "Card Tutor" },
      tutee: { id: tutee.id, englishName: "Card Tutee" },
    });
    expect(staffCards[1]).toMatchObject({
      color: "RED",
      reviewStatus: "VALID",
      reviewNote: "Confirmed with attendance log",
    });

    const viewerCards = await callerFor(viewerSession).admin.disciplinaryCards();
    expect(viewerCards).toHaveLength(2);
    expect(
      viewerCards.every((c) => c.reason === null && c.reviewNote === null),
    ).toBe(true);
  });

  it("crewApplications lists pending applications earliest-first and masks private fields for VIEWER", async () => {
    await db.crewApplication.createMany({
      data: [
        {
          name: "First Applicant",
          email: "first@example.test",
          gradeLevel: 11,
          preferredContact: "Discord",
          message: "Happy to patrol Mondays",
          status: "PENDING",
          createdAt: new Date("2026-03-01T08:00:00.000Z"),
        },
        {
          name: "Second Applicant",
          email: "second@example.test",
          gradeLevel: 10,
          preferredContact: "Email",
          message: "Available Wednesdays",
          status: "PENDING",
          createdAt: new Date("2026-03-02T08:00:00.000Z"),
        },
        {
          name: "Decided Applicant",
          email: "decided@example.test",
          status: "ACCEPTED",
        },
      ],
    });

    const staffApps = await callerFor(adminSession).admin.crewApplications();
    expect(staffApps).toHaveLength(2);
    expect(staffApps.map((a) => a.name)).toEqual([
      "First Applicant",
      "Second Applicant",
    ]);
    expect(staffApps[0]).toMatchObject({
      email: "first@example.test",
      preferredContact: "Discord",
      message: "Happy to patrol Mondays",
    });

    const viewerApps = await callerFor(viewerSession).admin.crewApplications();
    expect(viewerApps).toHaveLength(2);
    expect(viewerApps[0]).toMatchObject({
      name: "First Applicant",
      email: null,
      preferredContact: null,
      message: null,
    });
  });

  it("requeueTutorTutees and setUserCanTutor(canTutor: false) serialize cleanly with room/session-planning/tutee locks without deadlock and preserve superseded pairings (#1325, #1330)", async () => {
    const activeTerm = await db.term.create({
      data: {
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
      },
    });
    const [tutorA, tutorB, tutee1, tutee2, tuteeSuperseded] = await Promise.all([
      db.tutor.create({
        data: { englishName: "Tutor A", status: "OPTED_OUT" },
      }),
      db.tutor.create({
        data: { englishName: "Tutor B", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Learner 1", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Learner 2", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Superseded Learner", status: "ACTIVE" },
      }),
    ]);
    const linkedStaff = await db.user.create({
      data: {
        id: "staff-with-tutor",
        name: "Staff Tutor",
        email: "staff-tutor@example.test",
        role: "ADMIN",
        tutorId: tutorB.id,
        emailVerifiedAt: new Date(),
      },
    });

    const [currentA, supersededA, successorA, currentB] = await Promise.all([
      db.pairing.create({
        data: {
          tutorId: tutorA.id,
          termId: activeTerm.id,
          subject: "Calculus",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 960,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: tutee1.id }] },
        },
      }),
      db.pairing.create({
        data: {
          tutorId: tutorA.id,
          termId: activeTerm.id,
          subject: "Physics",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 960,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: tuteeSuperseded.id }] },
        },
      }),
      db.pairing.create({
        data: {
          tutorId: tutorB.id,
          termId: activeTerm.id,
          subject: "Physics",
          dayOfWeek: 4,
          startMin: 900,
          endMin: 960,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: tuteeSuperseded.id }] },
        },
      }),
      db.pairing.create({
        data: {
          tutorId: tutorB.id,
          termId: activeTerm.id,
          subject: "Chemistry",
          dayOfWeek: 3,
          startMin: 900,
          endMin: 960,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: tutee2.id }] },
        },
      }),
    ]);
    await db.pairingExecutionSuccessor.create({
      data: {
        sourcePairingId: supersededA.id,
        targetPairingId: successorA.id,
        receiptId: "synthetic-transfer-1330",
        effectiveAt: new Date("2026-09-01T00:00:00Z"),
      },
    });

    // 1. Barrier-serialized race for requeueTutorTutees against planned-room-schedule:
    // proves requeueTutorTutees blocks on planned-room-schedule rather than bypassing it.
    const requeueOrder: string[] = [];
    let roomLockHeld!: () => void;
    let releaseRoomLock!: () => void;
    const roomLockReady = new Promise<void>((r) => {
      roomLockHeld = r;
    });
    const roomLockDone = new Promise<void>((r) => {
      releaseRoomLock = r;
    });

    const roomBarrier = db.$transaction(async (tx) => {
      await lockPlannedRoomSchedule(tx);
      roomLockHeld();
      await roomLockDone;
      await lockSessionPlanning(tx);
      await lockEntity(tx, `tutee:${tutee1.id}`);
      requeueOrder.push("barrier-committed");
      return true;
    });

    await roomLockReady;
    let requeueSettled = false;
    const requeuePromise = callerFor(adminSession)
      .admin.requeueTutorTutees({ tutorId: tutorA.id })
      .then((res) => {
        requeueSettled = true;
        requeueOrder.push("requeue-completed");
        return res;
      });
    await new Promise((r) => setTimeout(r, 60));
    expect(requeueSettled).toBe(false);
    releaseRoomLock();

    const [roomWriterOk, requeueResult] = await Promise.all([
      roomBarrier,
      requeuePromise,
    ]);
    expect(roomWriterOk).toBe(true);
    expect(requeueOrder).toEqual(["barrier-committed", "requeue-completed"]);
    expect(requeueResult).toEqual({ ok: true, requeued: 1 });
    expect(
      await db.pairingTutee.count({ where: { pairingId: currentA.id } }),
    ).toBe(0);
    // Superseded active-term pairing on tutorA was preserved intact.
    expect(
      await db.pairingTutee.count({ where: { pairingId: supersededA.id } }),
    ).toBe(1);
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: tutee1.id } })).status,
    ).toBe("PENDING");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: tuteeSuperseded.id } }))
        .status,
    ).toBe("ACTIVE");

    // 2. Barrier-serialized race for setUserCanTutor(canTutor: false) against
    // session-planning -> Tutor FOR SHARE (the exact transferredPlanIsCurrent AB-BA
    // deadlock vector) + tutor:<id> + sorted tutee:* locks.
    const disableOrder: string[] = [];
    let plannerLockHeld!: () => void;
    let releasePlannerLock!: () => void;
    const plannerLockReady = new Promise<void>((r) => {
      plannerLockHeld = r;
    });
    const plannerLockDone = new Promise<void>((r) => {
      releasePlannerLock = r;
    });
    const sortedTutees = [tutee2.id, tuteeSuperseded.id].sort();

    const plannerBarrier = db.$transaction(async (tx) => {
      await lockSessionPlanning(tx);
      plannerLockHeld();
      await plannerLockDone;
      // Exact AB-BA deadlock probe: if setUserCanTutor had taken UPDATE "Tutor"
      // before lockSessionPlanning, this FOR SHARE would deadlock immediately.
      await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${tutorB.id} FOR SHARE`;
      await lockEntity(tx, `tutor:${tutorB.id}`);
      for (const id of sortedTutees) {
        await lockEntity(tx, `tutee:${id}`);
      }
      disableOrder.push("planner-committed");
      return true;
    });

    await plannerLockReady;
    let disableSettled = false;
    const disablePromise = callerFor(adminSession)
      .admin.setUserCanTutor({
        userId: linkedStaff.id,
        canTutor: false,
      })
      .then((res) => {
        disableSettled = true;
        disableOrder.push("disable-completed");
        return res;
      });
    await new Promise((r) => setTimeout(r, 60));
    expect(disableSettled).toBe(false);
    releasePlannerLock();

    const [plannerWriterOk, disableResult] = await Promise.all([
      plannerBarrier,
      disablePromise,
    ]);
    expect(plannerWriterOk).toBe(true);
    expect(disableOrder).toEqual(["planner-committed", "disable-completed"]);
    expect(disableResult).toEqual({ ok: true, linked: false });
    expect(
      await db.pairingTutee.count({ where: { pairingId: currentB.id } }),
    ).toBe(0);
    expect(
      (await db.tutor.findUniqueOrThrow({ where: { id: tutorB.id } })).status,
    ).toBe("ARCHIVED");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: tutee2.id } })).status,
    ).toBe("PENDING");
  });
});
