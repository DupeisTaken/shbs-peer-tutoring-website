import { createHash } from "node:crypto";
import type { PrismaSavepointContext } from "./db-scope";

export type LockMode = "SHARED" | "EXCLUSIVE";

export type CanonicalLockNode =
  | "ATTENDANCE_BARRIER"
  | "PROGRAM_PERIOD"
  | "USERNAME_NAMESPACE"
  | "PROGRAM_LEADERSHIP"
  | "TRANSLATION_DESTINATIONS"
  | "EMAIL_NOTIFICATIONS_SETTING"
  | "SECONDARY_EMAIL_BINDING_SETTING"
  | "ACCOUNT_PROFILE"
  | "POLICY"
  | "COURSE_CATALOGUE"
  | "PLANNED_ROOM_SCHEDULE"
  | "SESSION_PLANNING";

export type SortedLockFamily =
  | "account-profile"
  | "policy"
  | "meeting-record"
  | "meeting-hours"
  | "session-flag";

export type LockDagViolationCode =
  | "ORDER_INVERSION"
  | "UNSORTED_FAMILY_KEY"
  | "LOCK_UPGRADE_HAZARD"
  | "CONCURRENT_LOCK_ACQUISITION";

export type LockDagViolation = {
  code: LockDagViolationCode;
  requestedKey: string;
  requestedMode: LockMode;
  conflictingKey?: string;
  message: string;
};

export class LockDagViolationError extends Error {
  readonly violation: LockDagViolation;

  constructor(violation: LockDagViolation) {
    super(violation.message);
    this.name = "LockDagViolationError";
    this.violation = violation;
  }
}

const SAFE_STATIC_KEYS = new Set<string>([
  "attendance:catalogue-propagation",
  "program:period",
  "identity:username-namespace",
  "program:leadership",
  "translation:destinations",
  "course-catalogue",
  "planned-room-schedule",
  "session-planning",
  "policy:tutee-policy",
  "policy:tutor-policy",
  "signup-fields",
  "school-calendar",
  "program-calendar",
  "program-timezone",
  "program:timing-settings",
  "program:profile-policy",
  "program:captcha",
  "program:room-catalog",
  "program-record-transfer",
  "email-notifications-setting",
  "secondary-email-binding-setting",
  "announcements",
  "i18n",
  "home:page-slugs",
  "home:images",
  "home:sections",
  "home:news",
  "home:layout",
  "management-review-notifications",
]);

const SAFE_DYNAMIC_PREFIXES = new Set<string>([
  "account-profile",
  "policy",
  "meeting-record",
  "meeting-hours",
  "session-flag",
  "tutee",
  "tutor",
  "approval",
  "proposal",
  "attendance-correction",
  "attendance-day",
  "student-survey",
  "patrol",
  "recovery",
  "translation",
  "interview",
  "application",
  "account-invitation",
  "account-invitation-id",
  "request-notice",
  "student-signup-intent",
  "student-signup-intent-id",
  "school-hours-chain",
  "dm",
  "legacy-student",
  "membership",
  "historical-academic",
  "student-continuation",
  "student-abort",
  "student-feedback",
  "public-application",
  "email-change",
  "assignment-confirmation",
  "pairing-creation",
  "student-request-execution",
  "signup-notice",
  "patrol-submit",
  "message-moderation",
  "message-permission",
  "message-restriction",
  "qualification-request",
  "school-calendar",
  "session-calendar",
  "attendance",
  "audit",
  "account-email",
  "account-verification",
  "recovery-workflow-draft",
]);

/** Redact dynamic lock suffixes so emails/IDs never leak into errors or logs.
 * Unknown prefixes are hashed in full so keys like `email@example.invalid:123`
 * never disclose the text preceding the colon. */
export function redactLockKey(key: string): string {
  if (SAFE_STATIC_KEYS.has(key)) return key;
  const colonIdx = key.indexOf(":");
  if (colonIdx > 0) {
    const prefix = key.slice(0, colonIdx);
    if (SAFE_DYNAMIC_PREFIXES.has(prefix)) {
      const rest = key.slice(colonIdx + 1);
      const digest = createHash("sha256").update(rest).digest("hex").slice(0, 8);
      return `${prefix}:<${digest}>`;
    }
  }
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 8);
  return `<key:${digest}>`;
}

/**
 * Classify a lock key into a canonical partial-order node when it belongs to
 * the enforced lock DAG. Unclassified operation-local keys return `null` and
 * pass through without global tier constraints.
 */
export function classifyLockNode(key: string): CanonicalLockNode | null {
  if (key === "attendance:catalogue-propagation") return "ATTENDANCE_BARRIER";
  if (key === "program:period") return "PROGRAM_PERIOD";
  if (key === "identity:username-namespace") return "USERNAME_NAMESPACE";
  if (key === "program:leadership") return "PROGRAM_LEADERSHIP";
  if (key === "translation:destinations") return "TRANSLATION_DESTINATIONS";
  if (key === "email-notifications-setting")
    return "EMAIL_NOTIFICATIONS_SETTING";
  if (key === "secondary-email-binding-setting")
    return "SECONDARY_EMAIL_BINDING_SETTING";
  if (key.startsWith("account-profile:")) return "ACCOUNT_PROFILE";
  if (key.startsWith("policy:")) return "POLICY";
  if (key === "course-catalogue") return "COURSE_CATALOGUE";
  if (key === "planned-room-schedule") return "PLANNED_ROOM_SCHEDULE";
  if (key === "session-planning") return "SESSION_PLANNING";
  return null;
}

const SORTED_FAMILIES: readonly SortedLockFamily[] = [
  "account-profile",
  "policy",
  "meeting-record",
  "meeting-hours",
  "session-flag",
];

/**
 * Identify explicit entity-lock families whose distinct keys within one
 * transaction must be acquired in sorted ascending lexicographical order.
 *
 * Deliberately excludes generic `prefix:id` matching because namespaces like
 * `program:period` -> `program:leadership` or `translation:destinations` ->
 * `translation:<draftId>` represent distinct tiers, not homogeneous entity sets.
 */
export function classifySortedLockFamily(
  key: string,
): { family: SortedLockFamily; entityId: string } | null {
  for (const family of SORTED_FAMILIES) {
    const prefix = `${family}:`;
    if (key.startsWith(prefix) && key.length > prefix.length) {
      return { family, entityId: key.slice(prefix.length) };
    }
  }
  return null;
}

const POST_NAMESPACE_NODES: ReadonlySet<CanonicalLockNode> = new Set([
  "PROGRAM_LEADERSHIP",
  "TRANSLATION_DESTINATIONS",
  "EMAIL_NOTIFICATIONS_SETTING",
  "SECONDARY_EMAIL_BINDING_SETTING",
  "ACCOUNT_PROFILE",
  "POLICY",
  "COURSE_CATALOGUE",
  "PLANNED_ROOM_SCHEDULE",
  "SESSION_PLANNING",
]);

/**
 * Partial-order precedence relation `mustPrecede(earlier, later)`.
 *
 * Intentionally models ONLY universal cross-domain invariants (leaving
 * operation-specific exceptions such as late `account-profile:*` after
 * `course-catalogue`/`session-planning` in `student-continuation.ts` unconstrained):
 * - `ATTENDANCE_BARRIER` ≺ `PROGRAM_PERIOD` ≺ `USERNAME_NAMESPACE` ≺ all post-namespace canonical locks
 * - `PROGRAM_LEADERSHIP`, `TRANSLATION_DESTINATIONS`, `EMAIL_NOTIFICATIONS_SETTING`,
 *   and `SECONDARY_EMAIL_BINDING_SETTING` ≺ `ACCOUNT_PROFILE`
 * - `COURSE_CATALOGUE` ≺ `PLANNED_ROOM_SCHEDULE` ≺ `SESSION_PLANNING`
 */
export function mustPrecede(
  earlier: CanonicalLockNode,
  later: CanonicalLockNode,
): boolean {
  if (earlier === later) return false;
  if (earlier === "ATTENDANCE_BARRIER") return true;
  if (earlier === "PROGRAM_PERIOD") {
    return later === "USERNAME_NAMESPACE" || POST_NAMESPACE_NODES.has(later);
  }
  if (earlier === "USERNAME_NAMESPACE") {
    return POST_NAMESPACE_NODES.has(later);
  }
  if (
    earlier === "PROGRAM_LEADERSHIP" ||
    earlier === "TRANSLATION_DESTINATIONS" ||
    earlier === "EMAIL_NOTIFICATIONS_SETTING" ||
    earlier === "SECONDARY_EMAIL_BINDING_SETTING"
  ) {
    return later === "ACCOUNT_PROFILE";
  }
  if (earlier === "COURSE_CATALOGUE") {
    return later === "PLANNED_ROOM_SCHEDULE" || later === "SESSION_PLANNING";
  }
  if (earlier === "PLANNED_ROOM_SCHEDULE") {
    return later === "SESSION_PLANNING";
  }
  return false;
}

function modeSatisfies(held: LockMode, requested: LockMode): boolean {
  return held === "EXCLUSIVE" || requested === "SHARED";
}

export type TransactionLockSnapshot = {
  held: Map<string, LockMode>;
  heldNodes: Map<CanonicalLockNode, string>;
  familyMaxId: Map<SortedLockFamily, { entityId: string; key: string }>;
};

/**
 * Per-transaction advisory-lock ledger enforcing partial-order precedence,
 * sorted entity-family acquisition, shared->exclusive upgrade rejection, and
 * non-overlapping acquisition within a single transaction.
 */
export class TransactionLockLedger {
  private held = new Map<string, LockMode>();
  private readonly pending = new Set<string>();
  private heldNodes = new Map<CanonicalLockNode, string>();
  private familyMaxId = new Map<
    SortedLockFamily,
    { entityId: string; key: string }
  >();
  private savepointFrames: Array<{
    scopeId: string;
    snapshot: TransactionLockSnapshot;
  }> = [];

  /** Validate before issuing SQL; throws `LockDagViolationError` on violation. */
  beginAcquisition(key: string, mode: LockMode): void {
    const safeKey = redactLockKey(key);
    if (this.pending.size > 0) {
      const inFlight = redactLockKey([...this.pending][0]!);
      throw new LockDagViolationError({
        code: "CONCURRENT_LOCK_ACQUISITION",
        requestedKey: safeKey,
        requestedMode: mode,
        conflictingKey: inFlight,
        message: `Concurrent lock acquisition on the same transaction: requested ${safeKey} (${mode}) while ${inFlight} is still in flight.`,
      });
    }

    const existingMode = this.held.get(key);
    if (existingMode !== undefined) {
      if (modeSatisfies(existingMode, mode)) {
        // Re-entrant acquisition of an already-held lock at equal/weaker mode
        // cannot introduce a new wait-for edge; still mark pending until SQL finishes.
        this.pending.add(key);
        return;
      }
      throw new LockDagViolationError({
        code: "LOCK_UPGRADE_HAZARD",
        requestedKey: safeKey,
        requestedMode: mode,
        conflictingKey: safeKey,
        message: `Lock upgrade hazard: requested ${mode} lock on ${safeKey} while already holding ${existingMode} on the same transaction.`,
      });
    }

    const requestedNode = classifyLockNode(key);
    if (requestedNode !== null) {
      for (const [heldNode, heldKey] of this.heldNodes) {
        if (mustPrecede(requestedNode, heldNode)) {
          const safeHeld = redactLockKey(heldKey);
          throw new LockDagViolationError({
            code: "ORDER_INVERSION",
            requestedKey: safeKey,
            requestedMode: mode,
            conflictingKey: safeHeld,
            message: `Canonical lock-DAG inversion: attempted to acquire ${safeKey} (${requestedNode}) after already holding ${safeHeld} (${heldNode}).`,
          });
        }
      }
    }

    const familyEntry = classifySortedLockFamily(key);
    if (familyEntry !== null) {
      const prevMax = this.familyMaxId.get(familyEntry.family);
      if (prevMax && familyEntry.entityId < prevMax.entityId) {
        const safePrev = redactLockKey(prevMax.key);
        throw new LockDagViolationError({
          code: "UNSORTED_FAMILY_KEY",
          requestedKey: safeKey,
          requestedMode: mode,
          conflictingKey: safePrev,
          message: `Unsorted ${familyEntry.family}:* lock order: requested ${safeKey} after lexically greater ${safePrev}.`,
        });
      }
    }

    this.pending.add(key);
  }

  /** Record confirmed lock ownership strictly after PostgreSQL grants the lock. */
  commitAcquisition(key: string, mode: LockMode): void {
    this.pending.delete(key);
    const existing = this.held.get(key);
    const nextMode: LockMode =
      existing === "EXCLUSIVE" || mode === "EXCLUSIVE" ? "EXCLUSIVE" : "SHARED";
    this.held.set(key, nextMode);

    const node = classifyLockNode(key);
    if (node !== null && !this.heldNodes.has(node)) {
      this.heldNodes.set(node, key);
    }

    const familyEntry = classifySortedLockFamily(key);
    if (familyEntry !== null) {
      const prevMax = this.familyMaxId.get(familyEntry.family);
      if (!prevMax || familyEntry.entityId > prevMax.entityId) {
        this.familyMaxId.set(familyEntry.family, {
          entityId: familyEntry.entityId,
          key,
        });
      }
    }
  }

  /** Clear in-flight state without marking ownership if SQL rejects or cancels. */
  abortAcquisition(key: string): void {
    this.pending.delete(key);
  }

  /** Capture current confirmed lock state before entering a nested savepoint. */
  snapshot(): TransactionLockSnapshot {
    const familyCopy = new Map<
      SortedLockFamily,
      { entityId: string; key: string }
    >();
    for (const [family, entry] of this.familyMaxId) {
      familyCopy.set(family, { ...entry });
    }
    return {
      held: new Map(this.held),
      heldNodes: new Map(this.heldNodes),
      familyMaxId: familyCopy,
    };
  }

  /** Restore confirmed lock state after a nested savepoint rolls back. */
  restore(snapshot: TransactionLockSnapshot): void {
    this.pending.clear();
    this.held = new Map(snapshot.held);
    this.heldNodes = new Map(snapshot.heldNodes);
    const familyCopy = new Map<
      SortedLockFamily,
      { entityId: string; key: string }
    >();
    for (const [family, entry] of snapshot.familyMaxId) {
      familyCopy.set(family, { ...entry });
    }
    this.familyMaxId = familyCopy;
  }

  /**
   * Ensure every nested Prisma savepoint scope (`stack[1..]`) has a recorded
   * pre-savepoint snapshot so direct `outer.$transaction(...)` commit/rollback
   * updates the ledger accurately.
   */
  syncSavepointStack(scopeStack: readonly string[]): void {
    // Index 0 is the outer transaction scope; indices 1+ are nested savepoints.
    for (let i = 1; i < scopeStack.length; i += 1) {
      const scopeId = scopeStack[i];
      if (!scopeId) continue;
      if (!this.savepointFrames.some((frame) => frame.scopeId === scopeId)) {
        this.savepointFrames.push({ scopeId, snapshot: this.snapshot() });
      }
    }
  }

  /** Merge a committed direct Prisma savepoint's locks into its parent scope. */
  commitSavepointScope(scopeId: string): void {
    const idx = this.savepointFrames.findIndex(
      (frame) => frame.scopeId === scopeId,
    );
    if (idx >= 0) {
      this.savepointFrames.splice(idx);
    }
  }

  /** Discard locks acquired inside a rolled-back direct Prisma savepoint. */
  rollbackSavepointScope(scopeId: string): void {
    const idx = this.savepointFrames.findIndex(
      (frame) => frame.scopeId === scopeId,
    );
    if (idx >= 0) {
      const frame = this.savepointFrames[idx]!;
      this.savepointFrames.splice(idx);
      this.restore(frame.snapshot);
    }
  }

  /** Inspect held lock count for diagnostics/tests. */
  get size(): number {
    return this.held.size;
  }
}

const transactionLedgers = new WeakMap<object, TransactionLockLedger>();

type EngineTxRegistry = Map<
  string,
  { ledger: TransactionLockLedger; scopeState: { stack: string[] } }
>;

const hookedEngines = new WeakMap<object, EngineTxRegistry>();

function ensurePrismaEngineSavepointHook(
  ledger: TransactionLockLedger,
  ctx: PrismaSavepointContext,
): void {
  ledger.syncSavepointStack(ctx.scopeState.stack);
  const engine = ctx.engine;
  if (!engine) return;

  let registry = hookedEngines.get(engine);
  if (!registry) {
    registry = new Map();
    hookedEngines.set(engine, registry);
    const originalTransaction = engine.transaction.bind(engine);
    engine.transaction = async (
      action: string,
      headers: unknown,
      payload: unknown,
    ) => {
      const txId =
        payload &&
        typeof payload === "object" &&
        "id" in payload &&
        typeof (payload as { id?: unknown }).id === "string"
          ? (payload as { id: string }).id
          : null;
      const entry = txId ? registry!.get(txId) : undefined;
      if (entry && (action === "commit" || action === "rollback")) {
        const stack = entry.scopeState.stack;
        const activeScopeId = stack.at(-1);
        if (stack.length > 1 && activeScopeId) {
          if (action === "commit") {
            entry.ledger.commitSavepointScope(activeScopeId);
          } else {
            entry.ledger.rollbackSavepointScope(activeScopeId);
          }
        } else if (txId) {
          registry!.delete(txId);
        }
      }
      return originalTransaction(action, headers, payload);
    };
  }
  registry.set(ctx.txId, { ledger, scopeState: ctx.scopeState });
}

/**
 * Enable Lock-DAG enforcement automatically in Vitest unless explicitly disabled
 * (`SHBS_LOCK_DAG_ASSERT=0`), or in any runtime when `SHBS_LOCK_DAG_ASSERT=1`.
 * Zero overhead in production by default.
 */
export function isLockDagEnforcementEnabled(): boolean {
  const override = process.env.SHBS_LOCK_DAG_ASSERT;
  if (override === "1" || override === "true") return true;
  if (override === "0" || override === "false") return false;
  return process.env.VITEST === "true" || process.env.VITEST === "1";
}

export function getOrCreateTransactionLockLedger(
  txIdentity: object,
): TransactionLockLedger {
  let ledger = transactionLedgers.get(txIdentity);
  if (!ledger) {
    ledger = new TransactionLockLedger();
    transactionLedgers.set(txIdentity, ledger);
  }
  return ledger;
}

/**
 * Reset the Lock-DAG ledger between independent production operations that are
 * run sequentially inside a single rollback-only Vitest transaction fixture.
 * Refuses to execute outside Vitest so production code can never bypass checks.
 */
export function resetTransactionLockLedgerForTest(
  txIdentity: object | null,
): void {
  if (!isLockDagEnforcementEnabled()) return;
  if (process.env.VITEST !== "true" && process.env.VITEST !== "1") {
    throw new Error("resetTransactionLockLedgerForTest is test-only.");
  }
  if (txIdentity) {
    transactionLedgers.delete(txIdentity);
  }
}

/**
 * Wrap an advisory lock SQL call with partial-order Lock-DAG validation when
 * enforcement is enabled and `txIdentity` resolves to an active transaction.
 */
export async function withTrackedAdvisoryLock<T>(
  txIdentity: object | null,
  key: string,
  mode: LockMode,
  execute: () => Promise<T>,
  prismaSavepoint?: PrismaSavepointContext | null,
): Promise<T> {
  if (!txIdentity || !isLockDagEnforcementEnabled()) {
    return execute();
  }
  const ledger = getOrCreateTransactionLockLedger(txIdentity);
  if (prismaSavepoint) {
    ensurePrismaEngineSavepointHook(ledger, prismaSavepoint);
  }
  ledger.beginAcquisition(key, mode);
  try {
    const result = await execute();
    ledger.commitAcquisition(key, mode);
    return result;
  } catch (error) {
    ledger.abortAcquisition(key);
    throw error;
  }
}

/**
 * Guard a nested transaction savepoint sharing `txIdentity`'s ledger:
 * locks acquired before the savepoint remain visible inside it, committed
 * savepoint locks merge into the outer ledger, and rolled-back savepoints
 * restore the pre-savepoint snapshot.
 */
export async function withLockLedgerSavepoint<T>(
  txIdentity: object | null,
  work: () => Promise<T>,
): Promise<T> {
  if (!txIdentity || !isLockDagEnforcementEnabled()) {
    return work();
  }
  const ledger = getOrCreateTransactionLockLedger(txIdentity);
  const saved = ledger.snapshot();
  try {
    return await work();
  } catch (error) {
    ledger.restore(saved);
    throw error;
  }
}
