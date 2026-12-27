import superjson from "superjson";
import {
  APPROVAL_OPERATIONS,
  HEAD_TARGET_PROTECTED_OPERATIONS,
  HEAD_TARGET_PROTECTED_USER_OPERATIONS,
  classifyApproval,
  type ApprovalAuthority,
} from "~/lib/approval-policy";
import { requesterLabels } from "~/lib/requester-labels";
import { accountHistoryIds } from "~/server/account-history";
import { checkpointAdapterRequiresHead } from "~/server/recovery/checkpoint-contract";
import { isLivePrismaClient } from "~/server/db-scope";
import { inTransaction, type DomainDb } from "~/server/transactions";
import { extractCheckpointId } from "./replay-locks";

export async function reviewRequesterOptions(database: DomainDb) {
  return inTransaction(
    database,
    async (tx) => {
      if (isLivePrismaClient(tx)) {
        // Two-stage recursive loose index scan over ApprovalRequest_requesterId_createdAt_id_idx
        // plus User PK join avoids scanning the entire ApprovalRequest table.
        const rows = await tx.$queryRaw<
          Array<{
            requesterId: string;
            requesterName: string;
            userId: string | null;
            name: string | null;
            username: string | null;
            email: string | null;
          }>
        >`
          WITH RECURSIVE distinct_requesters AS (
            (
              SELECT ar."requesterId"
              FROM "ApprovalRequest" ar
              ORDER BY ar."requesterId" ASC
              LIMIT 1
            )
            UNION ALL
            SELECT next_r."requesterId"
            FROM distinct_requesters d
            CROSS JOIN LATERAL (
              SELECT ar."requesterId"
              FROM "ApprovalRequest" ar
              WHERE ar."requesterId" > d."requesterId"
              ORDER BY ar."requesterId" ASC
              LIMIT 1
            ) next_r
          )
          SELECT
            latest."requesterId",
            latest."requesterName",
            u.id AS "userId",
            u.name,
            u.username,
            u.email
          FROM distinct_requesters d
          CROSS JOIN LATERAL (
            SELECT ar."requesterId", ar."requesterName"
            FROM "ApprovalRequest" ar
            WHERE ar."requesterId" = d."requesterId"
            ORDER BY ar."createdAt" DESC, ar.id DESC
            LIMIT 1
          ) latest
          LEFT JOIN "User" u ON u.id = latest."requesterId"
        `;
        const requests = rows.map((row) => ({
          requesterId: row.requesterId,
          requesterName: row.requesterName,
        }));
        const users = rows.flatMap((row) =>
          row.userId !== null
            ? [
                {
                  id: row.userId,
                  name: row.name,
                  username: row.username,
                  email: row.email,
                },
              ]
            : [],
        );
        return requesterLabels(requests, users);
      }
      const requests = await tx.approvalRequest.findMany({
        distinct: ["requesterId"],
        select: { requesterId: true, requesterName: true },
        orderBy: { createdAt: "desc" },
      });
      const users = await tx.user.findMany({
        where: { id: { in: requests.map((request) => request.requesterId) } },
        select: { id: true, name: true, username: true, email: true },
      });
      return requesterLabels(requests, users);
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export function isOwnSelfServiceRequest(request: {
  operation: string;
  requesterId: string;
  payload: unknown;
  targets: unknown;
}): boolean {
  const targets =
    request.targets &&
    typeof request.targets === "object" &&
    !Array.isArray(request.targets)
      ? (request.targets as Record<string, unknown>)
      : null;
  if (targets?.participantSelfService === true) return true;
  if (request.operation === "departure.setState") {
    try {
      const decoded = superjson.deserialize(
        request.payload as Parameters<typeof superjson.deserialize>[0],
      );
      if (
        decoded &&
        typeof decoded === "object" &&
        "userId" in decoded &&
        decoded.userId === request.requesterId
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

function extractHeadProtectedTargetKey(
  operation: string,
  deserialized: unknown,
): string | null {
  if (
    !HEAD_TARGET_PROTECTED_OPERATIONS.has(operation) ||
    !deserialized ||
    typeof deserialized !== "object" ||
    Array.isArray(deserialized)
  ) {
    return null;
  }
  const obj = deserialized as Record<string, unknown>;
  if (
    HEAD_TARGET_PROTECTED_USER_OPERATIONS.has(operation) &&
    typeof obj.userId === "string" &&
    obj.userId.length > 0
  ) {
    return `user:${obj.userId}`;
  }
  if (
    operation === "admin.updateTutor" &&
    typeof obj.id === "string" &&
    obj.id.length > 0
  ) {
    return `tutor:${obj.id}`;
  }
  if (
    operation === "admin.updateTutee" &&
    typeof obj.id === "string" &&
    obj.id.length > 0
  ) {
    return `tutee:${obj.id}`;
  }
  if (
    operation === "messaging.setPermission" &&
    obj.target &&
    typeof obj.target === "object" &&
    !Array.isArray(obj.target)
  ) {
    const target = obj.target as Record<string, unknown>;
    if (target.type === "ROLE" && target.role === "HEAD") {
      return "role:HEAD";
    }
    if (
      target.type === "USER" &&
      typeof target.userId === "string" &&
      target.userId.length > 0
    ) {
      return `user:${target.userId}`;
    }
  }
  return null;
}

/** Review permissions reflect immutable requested effects, including conditional restores.
 * Unknown historical operations remain readable but cannot acquire replay authority. */
export function requestAuthority(
  request: {
    operation: string;
    payload: unknown;
    targets: unknown;
    state: string;
  },
  checkpointAdapters?: ReadonlyMap<string, string>,
  targetAccountRoles?: ReadonlyMap<string, string>,
) {
  if (!Object.hasOwn(APPROVAL_OPERATIONS, request.operation)) return null;
  const targets = request.targets as {
    reviewAuthority?: ApprovalAuthority;
  } | null;
  // Pending proposals adopt current governance without rewriting their original
  // authority or fingerprint. Completed decisions retain their historical policy.
  if (request.state !== "PENDING" && targets?.reviewAuthority)
    return targets.reviewAuthority;
  let deserialized: unknown;
  try {
    deserialized = superjson.deserialize(
      request.payload as Parameters<typeof superjson.deserialize>[0],
    );
  } catch {
    // Pending checkpoint restores and Head-protected account operations must fail
    // closed to HEAD-only authority when payload deserialization fails, never
    // falling back to a stored ADMIN rule.
    if (request.operation === "recovery.restoreCheckpoint") {
      const closed = classifyApproval(
        request.operation,
        {},
        {
          checkpointRequiresHead: true,
        },
      );
      return (
        closed && {
          ...closed,
          category: targets?.reviewAuthority?.category ?? closed.category,
        }
      );
    }
    if (HEAD_TARGET_PROTECTED_OPERATIONS.has(request.operation)) {
      const closed = classifyApproval(
        request.operation,
        {},
        {
          currentAccountRole: "HEAD",
        },
      );
      return (
        closed && {
          ...closed,
          category: targets?.reviewAuthority?.category ?? closed.category,
        }
      );
    }
    return targets?.reviewAuthority ?? null;
  }
  let checkpointRequiresHead: boolean | undefined;
  if (request.operation === "recovery.restoreCheckpoint") {
    const checkpointId = extractCheckpointId(request.payload);
    const adapter = checkpointId
      ? checkpointAdapters?.get(checkpointId)
      : undefined;
    // Fail closed to Head-only review whenever the checkpoint is missing,
    // not preloaded, PROGRAM_REFRESH, or an unrecognized adapter.
    checkpointRequiresHead = checkpointAdapterRequiresHead(adapter);
  }
  let currentAccountRole: string | undefined;
  const targetKey = extractHeadProtectedTargetKey(
    request.operation,
    deserialized,
  );
  if (targetKey === "role:HEAD") {
    currentAccountRole = "HEAD";
  } else if (targetKey) {
    // Fail closed to HEAD when targetAccountRoles was not preloaded for a
    // pending Head-protected operation (matching checkpointAdapters).
    currentAccountRole = targetAccountRoles
      ? targetAccountRoles.get(targetKey)
      : "HEAD";
  }
  const current = classifyApproval(request.operation, deserialized, {
    checkpointRequiresHead,
    currentAccountRole,
  });
  return (
    current && {
      ...current,
      category: targets?.reviewAuthority?.category ?? current.category,
    }
  );
}

export interface ListApprovalRequestsInput {
  state?: "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";
  requesterId?: string;
  requestId?: string;
  ownOnly?: boolean;
  page: number;
}

export async function listApprovalRequests(
  database: DomainDb,
  session: { role: string; user: { id: string } },
  input: ListApprovalRequestsInput,
) {
  return inTransaction(
    database,
    async (tx) => {
      const canReview =
        !input.ownOnly &&
        (session.role === "HEAD" || session.role === "ADMIN");
      const isStaff =
        session.role === "HEAD" ||
        session.role === "ADMIN" ||
        session.role === "COORDINATOR";
      const where = {
        // A detail link addresses one request independently of list filters/pagination.
        state: input.requestId ? undefined : input.state,
        id: input.requestId,
        requesterId: canReview
          ? input.requestId
            ? undefined
            : input.requesterId
          : { in: await accountHistoryIds(tx, session.user.id) },
      };
      const [rows, total, requesters] = await Promise.all([
        tx.approvalRequest.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 25,
          skip: input.requestId ? 0 : input.page * 25,
        }),
        tx.approvalRequest.count({ where }),
        // The current server role authorizes the directory in this same response.
        // Never enable a second privileged query from cached canReview client data.
        canReview && !input.requestId ? reviewRequesterOptions(tx) : [],
      ]);
      const checkpointIds = isStaff
        ? [
            ...new Set(
              rows.flatMap((request) => {
                if (request.operation !== "recovery.restoreCheckpoint")
                  return [];
                const id = extractCheckpointId(request.payload);
                return id ? [id] : [];
              }),
            ),
          ]
        : [];
      const targetUserIds = new Set<string>();
      const targetTutorIds = new Set<string>();
      const targetStudentIds = new Set<string>();
      if (isStaff) {
        for (const request of rows) {
          if (
            request.state !== "PENDING" ||
            !HEAD_TARGET_PROTECTED_OPERATIONS.has(request.operation)
          )
            continue;
          try {
            const decoded = superjson.deserialize(
              request.payload as unknown as Parameters<
                typeof superjson.deserialize
              >[0],
            );
            const key = extractHeadProtectedTargetKey(
              request.operation,
              decoded,
            );
            if (!key) continue;
            if (key.startsWith("user:")) targetUserIds.add(key.slice(5));
            else if (key.startsWith("tutor:"))
              targetTutorIds.add(key.slice(6));
            else if (key.startsWith("tutee:"))
              targetStudentIds.add(key.slice(6));
          } catch {
            // Malformed pending payloads fail closed inside requestAuthority().
          }
        }
      }
      const targetOrClauses = [
        ...(targetUserIds.size > 0
          ? [{ id: { in: [...targetUserIds] } }]
          : []),
        ...(targetTutorIds.size > 0
          ? [{ tutorId: { in: [...targetTutorIds] } }]
          : []),
        ...(targetStudentIds.size > 0
          ? [{ studentId: { in: [...targetStudentIds] } }]
          : []),
      ];
      const [checkpointRows, targetUserRows] = await Promise.all([
        checkpointIds.length
          ? tx.recoveryCheckpoint.findMany({
              where: { id: { in: checkpointIds } },
              select: { id: true, adapter: true },
            })
          : [],
        targetOrClauses.length
          ? tx.user.findMany({
              where: { OR: targetOrClauses },
              select: { id: true, role: true, tutorId: true, studentId: true },
            })
          : [],
      ]);
      const checkpointAdapters = new Map(
        checkpointRows.map((checkpoint) => [checkpoint.id, checkpoint.adapter]),
      );
      const targetAccountRoles = new Map<string, string>();
      for (const user of targetUserRows) {
        targetAccountRoles.set(`user:${user.id}`, user.role);
        if (user.tutorId)
          targetAccountRoles.set(`tutor:${user.tutorId}`, user.role);
        if (user.studentId)
          targetAccountRoles.set(`tutee:${user.studentId}`, user.role);
      }
      return {
        rows: rows.map((request) => {
          // Demoted staff lose read access to students'/tutors' FERPA records captured in
          // past management proposals; only their own self-service requests remain unredacted.
          const redact = !isStaff && !isOwnSelfServiceRequest(request);
          const authority = redact
            ? null
            : requestAuthority(
                request,
                checkpointAdapters,
                targetAccountRoles,
              );
          return {
            ...request,
            ...(redact ? { payload: {}, targets: {}, reviewNote: null } : {}),
            reviewerRoles: authority?.reviewerRoles ?? [],
            canDecide:
              canReview &&
              !redact &&
              !!authority &&
              authority.reviewerRoles.includes(
                session.role as "HEAD" | "ADMIN",
              ) &&
              (request.requesterId !== session.user.id ||
                session.role === "HEAD"),
          };
        }),
        total,
        canReview,
        headReviewer: session.role === "HEAD",
        viewerId: session.user.id,
        requesters,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}
