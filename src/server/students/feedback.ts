import { TRPCError } from "@trpc/server";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  combineSessionSubjects,
  isPrimaryBlockSession,
  selectBlockFeedback,
  sessionBlockKey,
} from "~/lib/session-blocks";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { notifyAdmins } from "~/server/notifications/create";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { ownedStudentIds } from "~/server/student-ownership";
import { isLivePrismaClient } from "~/server/db-scope";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";

const staff = (role: string) => ["HEAD", "ADMIN", "COORDINATOR"].includes(role);

type FeedbackJoinedRow = {
  id: string;
  studentId: string;
  sessionId: string;
  rating: number;
  body: string;
  updatedAt: Date;
  studentName: string | null;
  mergeGroupId: string | null;
  pairingSubject: string | null;
};

async function loadMergedSubjectByPair(
  client: Pick<DomainDb, "sessionTutee">,
  rows: readonly { studentId: string }[],
  mergedBlockKeys: readonly string[],
) {
  const mergedSubjectByPair = new Map<string, string>();
  if (mergedBlockKeys.length === 0) return mergedSubjectByPair;
  const studentIds = [...new Set(rows.map((r) => r.studentId))];
  const blockRows = await client.sessionTutee.findMany({
    where: {
      tuteeId: { in: studentIds },
      session: {
        OR: [
          { id: { in: [...mergedBlockKeys] } },
          { mergeGroupId: { in: [...mergedBlockKeys] } },
        ],
      },
    },
    select: {
      tuteeId: true,
      session: {
        select: {
          id: true,
          mergeGroupId: true,
          pairing: { select: { subject: true } },
        },
      },
    },
  });
  const grouped = new Map<
    string,
    { id: string; mergeGroupId: string | null; subject: string }[]
  >();
  for (const item of blockRows) {
    const pairKey = `${sessionBlockKey(item.session)}\0${item.tuteeId}`;
    const list = grouped.get(pairKey);
    const entry = {
      id: item.session.id,
      mergeGroupId: item.session.mergeGroupId,
      subject: item.session.pairing.subject,
    };
    if (list) list.push(entry);
    else grouped.set(pairKey, [entry]);
  }
  for (const [pairKey, entries] of grouped) {
    entries.sort(
      (a, b) =>
        Number(isPrimaryBlockSession(b)) - Number(isPrimaryBlockSession(a)) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const combined = combineSessionSubjects(entries.map((e) => e.subject));
    if (combined) mergedSubjectByPair.set(pairKey, combined);
  }
  return mergedSubjectByPair;
}

async function formatSqlFeedbackPage(
  client: Pick<DomainDb, "sessionTutee">,
  rawRows: readonly FeedbackJoinedRow[],
) {
  const more = rawRows.length > 20;
  const rows = rawRows.slice(0, 20);
  const mergedBlockKeys = [
    ...new Set(
      rows
        .filter((r) => r.mergeGroupId !== null)
        .map((r) =>
          sessionBlockKey({ id: r.sessionId, mergeGroupId: r.mergeGroupId }),
        ),
    ),
  ];
  const mergedSubjectByPair = await loadMergedSubjectByPair(
    client,
    rows,
    mergedBlockKeys,
  );
  return {
    more,
    rows: rows.map((r) => {
      const combinedSubject =
        r.mergeGroupId !== null
          ? mergedSubjectByPair.get(
              `${sessionBlockKey({ id: r.sessionId, mergeGroupId: r.mergeGroupId })}\0${r.studentId}`,
            )
          : undefined;
      return {
        id: r.id,
        studentId: r.studentId,
        sessionId: r.sessionId,
        rating: r.rating,
        body: r.body,
        updatedAt: r.updatedAt,
        studentName: r.studentName ?? "Deleted tutee",
        subject: combinedSubject ?? r.pairingSubject ?? "Archived session",
      };
    }),
  };
}

export async function fetchFeedbackPage(
  db: DomainDb,
  session: { role: string; tutorId: string | null },
  portalAccess: { canParticipate: boolean },
  page: number,
) {
  const isStaff = staff(session.role);
  const offset = page * 20;

  return inTransaction(
    db,
    async (tx) => {
      if (!isStaff) {
        if (!portalAccess.canParticipate || !session.tutorId) {
          throw new TRPCError({ code: "FORBIDDEN" });
        }
        const [settings, callerTutor] = await Promise.all([
          tx.studentSettings.findUnique({ where: { id: "program" } }),
          tx.tutor.findUnique({
            where: { id: session.tutorId },
            select: { status: true },
          }),
        ]);
        const shared = settings?.shareFeedbackWithTutors ?? false;
        if (!shared || callerTutor?.status !== "ACTIVE") {
          throw new TRPCError({ code: "FORBIDDEN" });
        }
      }

      if (isLivePrismaClient(tx)) {
        // Tutor path filters via `ANY(ARRAY(SELECT id FROM "Session" WHERE "tutorId" = ...))`
        // so PostgreSQL uses `Session_tutorId_id_shCount_idx` + `StudentFeedback_sessionId_idx`
        // instead of sequentially scanning all StudentFeedback rows.
        const rawRows = !isStaff
          ? await tx.$queryRaw<FeedbackJoinedRow[]>`
              SELECT
                f.id,
                f."studentId",
                f."sessionId",
                f.rating,
                f.body,
                f."updatedAt",
                t."englishName" AS "studentName",
                s."mergeGroupId" AS "mergeGroupId",
                p.subject AS "pairingSubject"
              FROM "StudentFeedback" f
              LEFT JOIN "Tutee" t ON t.id = f."studentId"
              LEFT JOIN "Session" s ON s.id = f."sessionId"
              LEFT JOIN "Pairing" p ON p.id = s."pairingId"
              WHERE f."sessionId" = ANY(ARRAY(
                SELECT s2.id FROM "Session" s2 WHERE s2."tutorId" = ${session.tutorId!}
              ))
              ORDER BY f."updatedAt" DESC, f.id DESC
              LIMIT 21 OFFSET ${offset}
            `
          : await tx.$queryRaw<FeedbackJoinedRow[]>`
              SELECT
                f.id,
                f."studentId",
                f."sessionId",
                f.rating,
                f.body,
                f."updatedAt",
                t."englishName" AS "studentName",
                s."mergeGroupId" AS "mergeGroupId",
                p.subject AS "pairingSubject"
              FROM "StudentFeedback" f
              LEFT JOIN "Tutee" t ON t.id = f."studentId"
              LEFT JOIN "Session" s ON s.id = f."sessionId"
              LEFT JOIN "Pairing" p ON p.id = s."pairingId"
              ORDER BY f."updatedAt" DESC, f.id DESC
              LIMIT 21 OFFSET ${offset}
            `;
        return formatSqlFeedbackPage(tx, rawRows);
      }

      // Prisma ORM fallback when $queryRaw is absent (e.g., unit-test doubles).
      const tutorSessionIds = !isStaff
        ? (
            await tx.session.findMany({
              where: { tutorId: session.tutorId! },
              select: { id: true },
            })
          ).map((s) => s.id)
        : null;
      const rawRows =
        tutorSessionIds?.length === 0
          ? []
          : await tx.studentFeedback.findMany({
              ...(tutorSessionIds
                ? { where: { sessionId: { in: tutorSessionIds } } }
                : {}),
              orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
              take: 21,
              skip: offset,
            });
      const more = rawRows.length > 20;
      const rows = rawRows.slice(0, 20);
      const [students, lessons] = await Promise.all([
        rows.length
          ? tx.tutee.findMany({
              where: { id: { in: rows.map((r) => r.studentId) } },
              select: { id: true, englishName: true },
            })
          : Promise.resolve([]),
        rows.length
          ? tx.session.findMany({
              where: { id: { in: rows.map((r) => r.sessionId) } },
              select: {
                id: true,
                mergeGroupId: true,
                pairing: { select: { subject: true } },
              },
            })
          : Promise.resolve([]),
      ]);
      const studentById = new Map(students.map((s) => [s.id, s.englishName]));
      const lessonById = new Map(lessons.map((l) => [l.id, l]));
      const mergedBlockKeys = [
        ...new Set(
          lessons
            .filter((l) => l.mergeGroupId !== null)
            .map((l) => sessionBlockKey(l)),
        ),
      ];
      const mergedSubjectByPair = await loadMergedSubjectByPair(
        tx,
        rows,
        mergedBlockKeys,
      );
      return {
        more,
        rows: rows.map((r) => {
          const lesson = lessonById.get(r.sessionId);
          const combinedSubject =
            lesson && lesson.mergeGroupId !== null
              ? mergedSubjectByPair.get(
                  `${sessionBlockKey(lesson)}\0${r.studentId}`,
                )
              : undefined;
          return {
            ...r,
            studentName: studentById.get(r.studentId) ?? "Deleted tutee",
            subject:
              combinedSubject ?? lesson?.pairing.subject ?? "Archived session",
          };
        }),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function getFeedbackSettings(db: DomainDb) {
  return (
    (await db.studentSettings.findUnique({ where: { id: "program" } }))
      ?.shareFeedbackWithTutors ?? false
  );
}

export function setFeedbackSettings(
  db: DomainDb,
  actorUserId: string,
  input: { share: boolean; expectedShare?: boolean },
) {
  return inTransaction(db, async (tx) => {
    // Acquire username namespace before User FOR SHARE to match the canonical lock hierarchy.
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actorUserId} FOR SHARE`;
    const actor = await tx.user.findUnique({
      where: { id: actorUserId },
      select: {
        name: true,
        username: true,
        role: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        schoolDeparture: { select: { reason: true } },
      },
    });
    if (
      !actor ||
      !["HEAD", "ADMIN"].includes(actor.role) ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt ||
      actor.schoolDeparture?.reason
    )
      throw new TRPCError({ code: "FORBIDDEN" });
    await lockEntity(tx, "student-settings:program");
    const current = await tx.studentSettings.findUnique({
      where: { id: "program" },
      select: { shareFeedbackWithTutors: true },
    });
    const currentShare = current?.shareFeedbackWithTutors ?? false;
    if (
      input.expectedShare !== undefined &&
      currentShare !== input.expectedShare
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "The setting changed. Reload and try again.",
      });
    await tx.studentSettings.upsert({
      where: { id: "program" },
      update: { shareFeedbackWithTutors: input.share },
      create: { shareFeedbackWithTutors: input.share },
    });
    await tx.auditLog.create({
      data: {
        userId: actorUserId,
        userName: actor.name ?? actor.username ?? null,
        operation: "student.setFeedbackSettings",
        action: `Feedback visibility: ${input.share ? "staff and assigned tutors" : "staff only"}`,
        entity: "StudentSettings",
        entityId: "program",
      },
    });
    return { ok: true };
  });
}

export function submitStudentFeedback(
  db: DomainDb,
  actorUserId: string,
  input: { sessionId: string; rating: number; body: string },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actorUserId} FOR SHARE`;
    const actor = await tx.user.findUnique({
      where: { id: actorUserId },
      select: {
        role: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        tuteeMember: true,
        schoolDeparture: { select: { reason: true } },
      },
    });
    if (
      !actor ||
      actor.role === "VIEWER" ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt ||
      (!actor.tuteeMember && !actor.schoolDeparture?.reason)
    )
      throw new TRPCError({ code: "FORBIDDEN" });
    const owned = await ownedStudentIds(tx, actorUserId);
    const attendance = await tx.sessionTutee.findFirst({
      where: { sessionId: input.sessionId, tuteeId: { in: owned } },
      include: {
        tutee: { select: { englishName: true } },
        session: {
          select: {
            id: true,
            mergeGroupId: true,
            date: true,
            pairing: { select: { subject: true } },
            tutor: { select: { englishName: true } },
          },
        },
      },
    });
    if (!attendance) throw new TRPCError({ code: "FORBIDDEN" });
    if (!actor.schoolDeparture?.reason) {
      await lockPolicy(tx, "tutee-policy");
      await requirePolicy(tx, actorUserId, "tutee-policy");
    }
    if (attendance.session.mergeGroupId === null) {
      await lockEntity(
        tx,
        `student-feedback:${attendance.tuteeId}:${input.sessionId}`,
      );
      const existing = await tx.studentFeedback.findUnique({
        where: {
          studentId_sessionId: {
            studentId: attendance.tuteeId,
            sessionId: input.sessionId,
          },
        },
        select: { rating: true, body: true },
      });
      const isUnchangedRetry =
        existing !== null &&
        existing.rating === input.rating &&
        existing.body === input.body;
      const row = await tx.studentFeedback.upsert({
        where: {
          studentId_sessionId: {
            studentId: attendance.tuteeId,
            sessionId: input.sessionId,
          },
        },
        update: { rating: input.rating, body: input.body },
        create: { studentId: attendance.tuteeId, ...input },
      });
      if (!isUnchangedRetry) {
        await notifyAdmins(
          {
            ...notificationInAppEvent("tutee_feedback_received", undefined, {
              en: `Tutee ${attendance.tutee.englishName} submitted feedback for ${attendance.session.pairing.subject} with ${attendance.session.tutor.englishName} on ${attendance.session.date.toISOString().slice(0, 10)}.`,
              zh: `学习伙伴 ${attendance.tutee.englishName} 提交了 ${attendance.session.date.toISOString().slice(0, 10)} 与辅导伙伴 ${attendance.session.tutor.englishName} 的 ${attendance.session.pairing.subject} 辅导反馈。`,
            }),
            title: "Tutee feedback received",
            link: "/admin/student-support",
          },
          undefined,
          tx,
        );
      }
      return row;
    }

    const blockKey = sessionBlockKey(attendance.session);
    const blockAttendances = await tx.sessionTutee.findMany({
      where: {
        tuteeId: { in: owned },
        session: {
          OR: [{ id: blockKey }, { mergeGroupId: blockKey }],
        },
      },
      include: {
        tutee: { select: { englishName: true } },
        session: {
          select: {
            id: true,
            mergeGroupId: true,
            date: true,
            pairing: { select: { subject: true } },
            tutor: { select: { englishName: true } },
          },
        },
      },
    });
    const orderedBlock = (
      blockAttendances.length ? blockAttendances : [attendance]
    ).sort(
      (a, b) =>
        Number(isPrimaryBlockSession(b.session)) -
          Number(isPrimaryBlockSession(a.session)) ||
        (a.session.id < b.session.id
          ? -1
          : a.session.id > b.session.id
            ? 1
            : 0) ||
        (a.tuteeId < b.tuteeId ? -1 : a.tuteeId > b.tuteeId ? 1 : 0),
    );
    const canonical = orderedBlock[0]!;
    const blockSessionIds = [
      ...new Set(orderedBlock.map((entry) => entry.session.id)),
    ];
    const combinedSubject =
      combineSessionSubjects(
        orderedBlock.map((entry) => entry.session.pairing.subject),
      ) || canonical.session.pairing.subject;

    await lockEntity(tx, `student-feedback:${canonical.tuteeId}:${blockKey}`);
    const existingRows = await tx.studentFeedback.findMany({
      where: {
        studentId: { in: owned },
        sessionId: { in: blockSessionIds },
      },
      select: {
        id: true,
        studentId: true,
        sessionId: true,
        rating: true,
        body: true,
        updatedAt: true,
      },
    });
    const existing = selectBlockFeedback(
      canonical.session.id,
      blockSessionIds,
      existingRows,
    );
    const isUnchangedRetry =
      existing !== null &&
      existing.rating === input.rating &&
      existing.body === input.body;
    const row = await tx.studentFeedback.upsert({
      where: {
        studentId_sessionId: {
          studentId: canonical.tuteeId,
          sessionId: canonical.session.id,
        },
      },
      update: { rating: input.rating, body: input.body },
      create: {
        studentId: canonical.tuteeId,
        sessionId: canonical.session.id,
        rating: input.rating,
        body: input.body,
      },
    });
    const staleFeedbackIds = existingRows
      .filter(
        (item) =>
          item.studentId !== canonical.tuteeId ||
          item.sessionId !== canonical.session.id,
      )
      .map((item) => item.id);
    if (staleFeedbackIds.length > 0) {
      await tx.studentFeedback.deleteMany({
        where: { id: { in: staleFeedbackIds } },
      });
    }
    if (!isUnchangedRetry) {
      await notifyAdmins(
        {
          ...notificationInAppEvent("tutee_feedback_received", undefined, {
            en: `Tutee ${canonical.tutee.englishName} submitted feedback for ${combinedSubject} with ${canonical.session.tutor.englishName} on ${canonical.session.date.toISOString().slice(0, 10)}.`,
            zh: `学习伙伴 ${canonical.tutee.englishName} 提交了 ${canonical.session.date.toISOString().slice(0, 10)} 与辅导伙伴 ${canonical.session.tutor.englishName} 的 ${combinedSubject} 辅导反馈。`,
          }),
          title: "Tutee feedback received",
          link: "/admin/student-support",
        },
        undefined,
        tx,
      );
    }
    return row;
  });
}
