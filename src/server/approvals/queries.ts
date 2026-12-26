import superjson from "superjson";
import {
  APPROVAL_OPERATIONS,
  classifyApproval,
  type ApprovalAuthority,
} from "~/lib/approval-policy";
import { requesterLabels } from "~/lib/requester-labels";
import { accountHistoryIds } from "~/server/account-history";
import { checkpointAdapterRequiresHead } from "~/server/recovery/checkpoint-contract";
import { inTransaction, type DomainDb } from "~/server/transactions";
import { extractCheckpointId } from "./replay-locks";

export async function reviewRequesterOptions(database: DomainDb) {
  return inTransaction(
    database,
    async (tx) => {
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
    // Pending checkpoint restores must fail closed to HEAD-only authority when
    // payload deserialization fails, never falling back to a stored ADMIN rule.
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
  const current = classifyApproval(request.operation, deserialized, {
    checkpointRequiresHead,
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
      const checkpointAdapters = checkpointIds.length
        ? new Map(
            (
              await tx.recoveryCheckpoint.findMany({
                where: { id: { in: checkpointIds } },
                select: { id: true, adapter: true },
              })
            ).map((checkpoint) => [checkpoint.id, checkpoint.adapter]),
          )
        : new Map<string, string>();
      return {
        rows: rows.map((request) => {
          // Demoted staff lose read access to students'/tutors' FERPA records captured in
          // past management proposals; only their own self-service requests remain unredacted.
          const redact = !isStaff && !isOwnSelfServiceRequest(request);
          const authority = redact
            ? null
            : requestAuthority(request, checkpointAdapters);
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
