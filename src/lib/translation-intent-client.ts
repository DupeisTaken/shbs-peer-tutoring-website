import { isPlainRecord } from "./is-plain-record";
import type {
  AcceptedTranslationReceipt,
  TranslationIntentMode,
  TranslationOperation,
  TranslationReceiptResult,
} from "./translation-intent";

export const TRANSLATION_INTENT_STORAGE_KEY = "translation-intents:v1";

const ALLOWED_OPERATIONS = new Set<TranslationOperation>([
  "localization.setString",
  "home.setContent",
  "home.setNewsTranslation",
  "home.setSectionTranslation",
  "home.setPageTitle",
]);

// Matches RFC-4122 / Zod v4 `z.uuid()` (8-4-4-4-12 hex with version/variant nibbles).
const UUID_RE =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;

function hasExactKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  const keys = Object.keys(record);
  return keys.length === allowed.length && keys.every((k) => allowed.includes(k));
}

export type TranslationIntentMetadata = {
  id: string;
  actorId: string;
  operation: TranslationOperation;
  mode: TranslationIntentMode;
};

function parseMetadata(value: unknown): TranslationIntentMetadata {
  if (
    !isPlainRecord(value) ||
    !hasExactKeys(value, ["id", "actorId", "operation", "mode"])
  ) {
    throw new Error("Invalid translation recovery metadata.");
  }
  const { id, actorId, operation, mode } = value;
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    throw new Error("Invalid translation recovery intent id.");
  }
  if (typeof actorId !== "string" || actorId.length === 0) {
    throw new Error("Invalid translation recovery actor id.");
  }
  if (
    typeof operation !== "string" ||
    !ALLOWED_OPERATIONS.has(operation as TranslationOperation)
  ) {
    throw new Error("Invalid translation recovery operation.");
  }
  if (mode !== "DRAFT" && mode !== "PUBLISH") {
    throw new Error("Invalid translation recovery mode.");
  }
  return {
    id: id.toLowerCase(),
    actorId,
    operation: operation as TranslationOperation,
    mode,
  };
}

export type TranslationIntentPhase =
  "PENDING" | "UNKNOWN" | "ACCEPTED" | "STOPPED";
export type TranslationIntentClientError =
  "storage" | "submit" | "read" | "refresh" | "authority";
export type TranslationAuthorityProof = {
  actorId: string | null;
  mode: TranslationIntentMode;
  canSubmit: boolean;
};

export function parseTranslationAuthorityProof(
  value: unknown,
): TranslationAuthorityProof {
  if (
    !isPlainRecord(value) ||
    !hasExactKeys(value, ["actorId", "mode", "canSubmit"])
  ) {
    throw new Error("Invalid translation authority proof.");
  }
  const { actorId, mode, canSubmit } = value;
  if (actorId !== null && (typeof actorId !== "string" || actorId.length === 0)) {
    throw new Error("Invalid translation authority actor.");
  }
  if (mode !== "DRAFT" && mode !== "PUBLISH") {
    throw new Error("Invalid translation authority mode.");
  }
  if (typeof canSubmit !== "boolean") {
    throw new Error("Invalid translation authority flag.");
  }
  return { actorId, mode, canSubmit };
}
export function isTranslationAuthorityError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("data" in error)) return false;
  const data: unknown = error.data;
  return (
    !!data &&
    typeof data === "object" &&
    "code" in data &&
    (data.code === "FORBIDDEN" || data.code === "UNAUTHORIZED")
  );
}
export type TranslationIntentEntry = {
  metadata: TranslationIntentMetadata;
  status: TranslationIntentPhase;
  absent: boolean;
  error: TranslationIntentClientError | null;
  receipt?: Exclude<TranslationReceiptResult, { status: "NOT_RECORDED" }>;
  canRetry: boolean;
  canRefresh: boolean;
  needsAuthority: boolean;
  canRecheck: boolean;
};
export type TranslationIntentSnapshot = {
  ready: boolean;
  storageError: boolean;
  entries: readonly TranslationIntentEntry[];
};
type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;
export type TranslationIntentOwner = {
  canRetry: () => boolean;
  retry: () => Promise<unknown>;
  canRefresh: () => boolean;
  accept: (receipt: AcceptedTranslationReceipt) => Promise<unknown>;
  stop: (
    receipt: Extract<TranslationReceiptResult, { status: "STOPPED" }>,
  ) => Promise<unknown>;
  refresh: () => Promise<unknown>;
  needsAuthority?: () => boolean;
  canRecheck?: () => boolean;
  recheck?: () => Promise<unknown>;
  denyAuthority?: () => void;
};
const reference = (metadata: TranslationIntentMetadata) =>
  `${metadata.actorId}\0${metadata.id.toLowerCase()}`;
export const isTranslationIntentUnresolved = (entry: TranslationIntentEntry) =>
  entry.status === "PENDING" || entry.status === "UNKNOWN";

/** Validate metadata responses before treating anything as historical evidence.
 * Missing/null/denied responses are never equivalent to NOT_RECORDED. */
export function parseTranslationIntentReceipt(
  metadata: TranslationIntentMetadata,
  value: unknown,
): TranslationReceiptResult {
  if (!isPlainRecord(value)) {
    throw new Error("Invalid translation receipt result.");
  }
  const normalizedId = metadata.id.toLowerCase();
  if (
    value.version !== 1 ||
    typeof value.intentId !== "string" ||
    value.intentId.toLowerCase() !== normalizedId
  ) {
    throw new Error("Invalid translation receipt identity.");
  }
  let result: TranslationReceiptResult;
  if (value.status === "NOT_RECORDED") {
    result = {
      status: "NOT_RECORDED",
      version: 1,
      intentId: normalizedId,
    };
  } else if (value.status === "STOPPED") {
    if (!(value.stoppedAt instanceof Date) || Number.isNaN(value.stoppedAt.getTime())) {
      throw new Error("Invalid stopped translation receipt.");
    }
    result = {
      status: "STOPPED",
      version: 1,
      intentId: normalizedId,
      stoppedAt: value.stoppedAt,
    };
  } else if (value.status === "ACCEPTED") {
    const expectedOutcome =
      metadata.mode === "DRAFT" ? "DRAFT_SUBMITTED" : "PUBLISHED";
    if (
      value.operation !== metadata.operation ||
      value.mode !== metadata.mode ||
      value.outcome !== expectedOutcome ||
      !(value.acceptedAt instanceof Date) ||
      Number.isNaN(value.acceptedAt.getTime()) ||
      (value.draftId !== null &&
        (typeof value.draftId !== "string" || value.draftId.length === 0)) ||
      (value.cleared !== null && typeof value.cleared !== "boolean") ||
      typeof value.replayed !== "boolean"
    ) {
      throw new Error("Invalid accepted translation receipt.");
    }
    result = {
      status: "ACCEPTED",
      version: 1,
      intentId: normalizedId,
      operation: metadata.operation,
      mode: metadata.mode,
      outcome: expectedOutcome,
      acceptedAt: value.acceptedAt,
      draftId: value.draftId,
      cleared: value.cleared,
      replayed: value.replayed,
    };
  } else {
    throw new Error("Invalid translation receipt status.");
  }
  if (
    result.status === "ACCEPTED" &&
    (metadata.mode === "DRAFT") !== (result.draftId !== null)
  )
    throw new Error("Invalid translation receipt result.");
  if (result.status === "ACCEPTED") {
    const clearable =
      metadata.operation === "localization.setString" ||
      metadata.operation === "home.setContent";
    if (
      clearable
        ? result.cleared === null ||
          (metadata.mode === "DRAFT" && result.cleared)
        : result.cleared !== null
    )
      throw new Error("Invalid translation receipt clear result.");
  }
  return result;
}

/** Metadata only. Exact text/sender callbacks live in the mounted hook, never
 * in this persisted registry. Terminal states absorb stale in-flight reads. */
export function createTranslationIntentClient(storage: () => Storage) {
  const entries = new Map<string, TranslationIntentEntry>();
  const terminals = new Map<
    string,
    Exclude<TranslationReceiptResult, { status: "NOT_RECORDED" }>
  >();
  const owners = new Map<string, TranslationIntentOwner>();
  const listeners = new Set<() => void>();
  let snapshot: TranslationIntentSnapshot = {
    ready: false,
    storageError: false,
    entries: [],
  };
  const publish = (
    change: Partial<
      Pick<TranslationIntentSnapshot, "ready" | "storageError">
    > = {},
  ) => {
    snapshot = {
      ...snapshot,
      ...change,
      entries: [...entries].map(([key, entry]) =>
        Object.freeze({
          ...entry,
          canRetry:
            entry.status === "UNKNOWN" &&
            (owners.get(key)?.canRetry() ?? false),
          canRefresh:
            entry.status === "ACCEPTED" &&
            (owners.get(key)?.canRefresh() ?? false),
          needsAuthority: owners.get(key)?.needsAuthority?.() ?? false,
          canRecheck: owners.get(key)?.canRecheck?.() ?? false,
        }),
      ),
    };
    for (const listener of listeners) listener();
  };
  const persist = (records: readonly TranslationIntentMetadata[]) => {
    // Construct every object explicitly: no body/hash/version/receipt can leak
    // through a spread, even if a caller supplied extra runtime properties.
    const raw = JSON.stringify(
      records.map(({ id, actorId, operation, mode }) => ({
        id,
        actorId,
        operation,
        mode,
      })),
    );
    const target = storage();
    target.setItem(TRANSLATION_INTENT_STORAGE_KEY, raw);
    if (target.getItem(TRANSLATION_INTENT_STORAGE_KEY) !== raw)
      throw new Error("Translation recovery metadata was not persisted.");
  };
  const hydrate = () => {
    if (snapshot.ready && !snapshot.storageError) return;
    try {
      const raw = storage().getItem(TRANSLATION_INTENT_STORAGE_KEY);
      const parsed: unknown = raw === null ? [] : JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        throw new Error("Invalid translation recovery list.");
      }
      const records = parsed.map(parseMetadata);
      const identities = new Set<string>();
      const pendingAdds: Array<[string, TranslationIntentEntry]> = [];
      for (const record of records) {
        const metadata = Object.freeze(record);
        const key = reference(metadata);
        if (identities.has(key))
          throw new Error("Duplicate recovery identity.");
        identities.add(key);
        const existing = entries.get(key);
        if (
          existing &&
          JSON.stringify(existing.metadata) !== JSON.stringify(metadata)
        )
          throw new Error("Recovery identity changed.");
        if (!existing)
          pendingAdds.push([
            key,
            {
              metadata,
              status: "UNKNOWN",
              absent: false,
              error: null,
              canRetry: false,
              canRefresh: false,
              needsAuthority: false,
              canRecheck: false,
            },
          ]);
      }
      // Validate and persist atomically before mutating in-memory `entries` so a
      // corrupt/duplicate record or quota failure never leaks partial entries.
      // A storage retry cannot erase an unresolved in-memory fence.
      persist([
        ...[...entries.values()].map((entry) => entry.metadata),
        ...pendingAdds.map(([, entry]) => entry.metadata),
      ]);
      for (const [key, entry] of pendingAdds) entries.set(key, entry);
      publish({ ready: true, storageError: false });
    } catch {
      publish({ storageError: true });
    }
  };
  const entryFor = (metadata: TranslationIntentMetadata) => {
    const entry = entries.get(reference(metadata));
    if (!entry)
      throw new Error("Translation recovery metadata is unavailable.");
    return entry;
  };
  const client = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    hydrate,
    touch: () => publish(),
    terminal: (metadata: TranslationIntentMetadata) =>
      terminals.get(reference(metadata)),
    admit(value: TranslationIntentMetadata) {
      hydrate();
      if (!snapshot.ready || snapshot.storageError)
        throw new Error("Translation recovery storage is unavailable.");
      const metadata = Object.freeze(parseMetadata(value));
      if (
        [...entries.values()].some(
          (entry) =>
            entry.metadata.actorId === metadata.actorId &&
            isTranslationIntentUnresolved(entry),
        )
      )
        throw new Error("Resolve the previous translation request first.");
      if (
        entries.has(reference(metadata)) ||
        terminals.has(reference(metadata))
      )
        throw new Error("Translation request identity already exists.");
      try {
        persist(
          [...entries.values()].map((entry) => entry.metadata).concat(metadata),
        );
      } catch (error) {
        publish({ storageError: true });
        throw error;
      }
      entries.set(reference(metadata), {
        metadata,
        status: "PENDING",
        absent: false,
        error: null,
        canRetry: false,
        canRefresh: false,
        needsAuthority: false,
        canRecheck: false,
      });
      publish();
      return metadata;
    },
    register(
      metadata: TranslationIntentMetadata,
      owner: TranslationIntentOwner,
    ) {
      const key = reference(metadata);
      owners.set(key, owner);
      publish();
      return () => {
        if (owners.get(key) !== owner) return;
        owners.delete(key);
        const entry = entries.get(key);
        if (entry?.status === "PENDING")
          entries.set(key, { ...entry, status: "UNKNOWN" });
        publish();
      };
    },
    unknown(
      metadata: TranslationIntentMetadata,
      error: TranslationIntentClientError = "submit",
    ) {
      if (
        !entries.has(reference(metadata)) &&
        terminals.has(reference(metadata))
      )
        return;
      const entry = entryFor(metadata);
      if (isTranslationIntentUnresolved(entry))
        entries.set(reference(metadata), {
          ...entry,
          status: "UNKNOWN",
          error,
        });
      publish();
    },
    error(
      metadata: TranslationIntentMetadata,
      error: TranslationIntentClientError | null,
    ) {
      if (
        !entries.has(reference(metadata)) &&
        terminals.has(reference(metadata))
      )
        return;
      const entry = entryFor(metadata);
      entries.set(reference(metadata), { ...entry, error });
      publish();
    },
    resolve(metadata: TranslationIntentMetadata, value: unknown) {
      const result = parseTranslationIntentReceipt(metadata, value);
      const historical = terminals.get(reference(metadata));
      if (historical) return historical;
      const entry = entryFor(metadata);
      if (!isTranslationIntentUnresolved(entry)) return entry.receipt!;
      if (result.status === "NOT_RECORDED") {
        entries.set(reference(metadata), {
          ...entry,
          status: "UNKNOWN",
          absent: true,
          error: null,
        });
      } else {
        terminals.set(reference(metadata), result);
        entries.set(reference(metadata), {
          ...entry,
          status: result.status,
          receipt: result,
          absent: false,
          error: null,
        });
      }
      publish();
      return result;
    },
    async deliver(metadata: TranslationIntentMetadata) {
      if (
        !entries.has(reference(metadata)) &&
        terminals.has(reference(metadata))
      )
        return;
      const entry = entryFor(metadata);
      const owner = owners.get(reference(metadata));
      // Always settle the owner's pure local receipt first. Its callback owns
      // the separate live authority/lifetime gate before any protected reads.
      if (entry.receipt?.status === "ACCEPTED" && owner)
        await owner.accept(entry.receipt);
      if (entry.receipt?.status === "STOPPED" && owner)
        await owner.stop(entry.receipt);
    },
    async retry(metadata: TranslationIntentMetadata) {
      const entry = entryFor(metadata);
      const owner = owners.get(reference(metadata));
      if (entry.status === "UNKNOWN" && owner?.canRetry()) await owner.retry();
    },
    async refresh(metadata: TranslationIntentMetadata) {
      const entry = entryFor(metadata);
      const owner = owners.get(reference(metadata));
      if (entry.status === "ACCEPTED" && owner?.canRefresh())
        await owner.refresh();
    },
    denyAuthority(metadata: TranslationIntentMetadata) {
      if (terminals.has(reference(metadata))) return;
      if (isTranslationIntentUnresolved(entryFor(metadata)))
        owners.get(reference(metadata))?.denyAuthority?.();
    },
    async recheck(metadata: TranslationIntentMetadata) {
      const owner = owners.get(reference(metadata));
      if (owner?.canRecheck?.()) await owner.recheck?.();
    },
    dismiss(metadata: TranslationIntentMetadata) {
      const entry = entryFor(metadata);
      if (isTranslationIntentUnresolved(entry))
        throw new Error("Stop or resolve this request before dismissing it.");
      try {
        persist(
          [...entries.values()]
            .filter((item) => item !== entry)
            .map((item) => item.metadata),
        );
      } catch (error) {
        publish({ storageError: true });
        throw error;
      }
      entries.delete(reference(metadata));
      owners.delete(reference(metadata));
      publish();
    },
  };
  return client;
}

export const translationIntentClient = createTranslationIntentClient(
  () => window.sessionStorage,
);
export type TranslationIntentClient = ReturnType<
  typeof createTranslationIntentClient
>;
export type { TranslationIntentMode, TranslationOperation };
