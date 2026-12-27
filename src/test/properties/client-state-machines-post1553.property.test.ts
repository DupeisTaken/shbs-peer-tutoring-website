import { QueryObserver } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { isSseChangeRelevant } from "~/app/_components/use-schedule-poll-sync";
import {
  PRESENTATION_ONLY_QUERY_PARAMS,
  hasOnlyPresentationQueryChanges,
} from "~/lib/gate-query-params";
import {
  IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS,
  MAX_SCHEDULED_WAKEUP_DELAY_MS,
  SCHEDULED_REFRESH_POLL_WINDOW_MS,
  computeIdlePollInterval,
  computeInFlightDeliveryBackoffMs,
  computeScheduledRefreshBoundaryDelayMs,
  computeScheduledRefreshPollInterval,
  stepInFlightDeliveryBackoff,
  type InFlightDeliveryBackoffState,
} from "~/lib/idle-poll";
import { invalidateAssignmentMatchingContext } from "~/lib/invalidate-matching-context";
import {
  invalidateAndReport,
  refreshAndRead,
  type InvalidationTarget,
} from "~/lib/invalidate-refresh";
import { parseLandingEditorView } from "~/lib/landing-editor-view";
import {
  notificationCategories,
  type NotificationCategory,
} from "~/lib/notification-categories";
import {
  buildSetNotificationPreferencesPayload,
  captureNotificationLocks,
  editEmailLocale,
  editNotificationCategoryBatch,
  editNotificationCategoryChannel,
  editNotificationCategoryChoice,
  editSecondaryRecipients,
  resolveDisplayedNotificationPreferences,
  type NotificationPreferenceChoiceValue,
  type NotificationPreferencePatchDraft,
  type NotificationPreferenceRowSnapshot,
  type NotificationPreferencesServerSnapshot,
} from "~/lib/notification-preference-draft";
import {
  VIEW_STATE_PREFIX,
  clearOtherViewIdentities,
  readViewState,
  viewFields,
  viewStateKey,
  writeViewState,
  type ViewState,
} from "~/lib/session-view-state";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { studentAbortReasonHash } from "~/lib/student-abort-intent";
import {
  isStudentAbortReceiptPost,
  studentAbortReceiptPath,
} from "~/lib/student-abort-receipt-transport";
import {
  TRANSLATION_INTENT_STORAGE_KEY,
  createTranslationIntentClient,
  isTranslationAuthorityError,
  isTranslationIntentUnresolved,
  parseTranslationAuthorityProof,
  parseTranslationIntentReceipt,
  type TranslationIntentClient,
  type TranslationIntentMetadata,
  type TranslationIntentMode,
  type TranslationOperation,
} from "~/lib/translation-intent-client";
import { invalidateTuteeViews } from "~/lib/tutee-cache";
import {
  NON_PREFIX_ADMIN_SAVE_OPERATIONS,
  isAdminSaveMutation,
  retryQuery,
} from "~/trpc/query-client";
import { createTestQueryClient } from "~/test/query-client";
import {
  PROP_RUNS,
  createMemoryStorage,
  prototypeKeyArb,
  safeIdArb,
} from "./helpers";

const TRANSLATION_OPERATIONS: readonly TranslationOperation[] = [
  "localization.setString",
  "home.setContent",
  "home.setNewsTranslation",
  "home.setSectionTranslation",
  "home.setPageTitle",
] as const;

const TRANSLATION_MODES: readonly TranslationIntentMode[] = [
  "DRAFT",
  "PUBLISH",
] as const;

const uuidV4Arb: fc.Arbitrary<string> = fc
  .tuple(
    fc.string({ unit: fc.constantFrom(..."0123456789abcdef".split("")), minLength: 8, maxLength: 8 }),
    fc.string({ unit: fc.constantFrom(..."0123456789abcdef".split("")), minLength: 4, maxLength: 4 }),
    fc.string({ unit: fc.constantFrom(..."0123456789abcdef".split("")), minLength: 3, maxLength: 3 }),
    fc.constantFrom("8", "9", "a", "b"),
    fc.string({ unit: fc.constantFrom(..."0123456789abcdef".split("")), minLength: 3, maxLength: 3 }),
    fc.string({ unit: fc.constantFrom(..."0123456789abcdef".split("")), minLength: 12, maxLength: 12 }),
  )
  .map(([a, b, c, variant, d, e]) => `${a}-${b}-4${c}-${variant}${d}-${e}`);

function makeAcceptedReceipt(
  metadata: TranslationIntentMetadata,
  replayed: boolean,
) {
  const clearable =
    metadata.operation === "localization.setString" ||
    metadata.operation === "home.setContent";
  return {
    status: "ACCEPTED" as const,
    version: 1 as const,
    intentId: metadata.id,
    operation: metadata.operation,
    mode: metadata.mode,
    outcome:
      metadata.mode === "DRAFT"
        ? ("DRAFT_SUBMITTED" as const)
        : ("PUBLISHED" as const),
    acceptedAt: new Date("2026-10-15T12:00:00.000Z"),
    draftId: metadata.mode === "DRAFT" ? `draft-${metadata.id.slice(0, 8)}` : null,
    cleared: clearable ? (metadata.mode === "DRAFT" ? false : true) : null,
    replayed,
  };
}

function makeStoppedReceipt(metadata: TranslationIntentMetadata) {
  return {
    status: "STOPPED" as const,
    version: 1 as const,
    intentId: metadata.id,
    stoppedAt: new Date("2026-10-15T12:05:00.000Z"),
  };
}

describe("1. TranslationIntentClient stateful model (fc.commands) & receipt parsers", () => {
  type ModelEntry = {
    metadata: TranslationIntentMetadata;
    status: "PENDING" | "UNKNOWN" | "ACCEPTED" | "STOPPED";
    absent: boolean;
  };
  type IntentModel = {
    ready: boolean;
    storageError: boolean;
    throwOnSet: boolean;
    entries: Map<string, ModelEntry>;
    terminals: Map<string, "ACCEPTED" | "STOPPED">;
    knownMetadata: TranslationIntentMetadata[];
  };
  type IntentReal = {
    client: TranslationIntentClient;
    storage: ReturnType<typeof createMemoryStorage> & {
      setThrow: (flag: boolean) => void;
    };
  };

  const entryKey = (m: TranslationIntentMetadata) => `${m.actorId}\0${m.id}`;

  function assertClientMatchesModel(m: IntentModel, r: IntentReal) {
    const snap = r.client.getSnapshot();
    expect(snap.ready).toBe(m.ready);
    expect(snap.storageError).toBe(m.storageError);
    expect(snap.entries).toHaveLength(m.entries.size);

    // Invariant: at most one unresolved (PENDING | UNKNOWN) intent per actorId.
    const unresolvedPerActor = new Map<string, number>();
    for (const entry of snap.entries) {
      const k = entryKey(entry.metadata);
      const expected = m.entries.get(k);
      expect(expected).toBeDefined();
      expect(entry.status).toBe(expected!.status);
      expect(entry.absent).toBe(expected!.absent);
      if (isTranslationIntentUnresolved(entry)) {
        unresolvedPerActor.set(
          entry.metadata.actorId,
          (unresolvedPerActor.get(entry.metadata.actorId) ?? 0) + 1,
        );
      }
      const terminal = r.client.terminal(entry.metadata);
      if (m.terminals.has(k)) {
        expect(terminal?.status).toBe(m.terminals.get(k));
      } else {
        expect(terminal).toBeUndefined();
      }
    }
    for (const count of unresolvedPerActor.values()) {
      expect(count).toBeLessThanOrEqual(1);
    }

    // When hydrated cleanly without a storage fault, persisted metadata matches in-memory entries exactly.
    if (m.ready && !m.storageError) {
      const raw = r.storage.getItem(TRANSLATION_INTENT_STORAGE_KEY);
      expect(raw).not.toBeNull();
      const persisted = JSON.parse(raw!) as TranslationIntentMetadata[];
      expect(persisted.map(entryKey).sort()).toEqual(
        [...m.entries.keys()].sort(),
      );
    }
  }

  class HydrateCleanCmd implements fc.Command<IntentModel, IntentReal> {
    check = () => true;
    run(m: IntentModel, r: IntentReal) {
      r.client.hydrate();
      if (!(m.ready && !m.storageError)) {
        if (m.throwOnSet) {
          m.storageError = true;
        } else {
          m.ready = true;
          m.storageError = false;
        }
      }
      assertClientMatchesModel(m, r);
    }
    toString = () => "HydrateClean";
  }

  class ToggleQuotaCmd implements fc.Command<IntentModel, IntentReal> {
    constructor(readonly shouldThrow: boolean) {}
    check = () => true;
    run(m: IntentModel, r: IntentReal) {
      m.throwOnSet = this.shouldThrow;
      r.storage.setThrow(this.shouldThrow);
    }
    toString = () => `ToggleQuota(${this.shouldThrow})`;
  }

  class AdmitCmd implements fc.Command<IntentModel, IntentReal> {
    constructor(readonly metadata: TranslationIntentMetadata) {}
    check = () => true;
    run(m: IntentModel, r: IntentReal) {
      const key = entryKey(this.metadata);
      const wouldHydrate = !(m.ready && !m.storageError);
      const actorHasUnresolved = [...m.entries.values()].some(
        (e) =>
          e.metadata.actorId === this.metadata.actorId &&
          (e.status === "PENDING" || e.status === "UNKNOWN"),
      );
      const duplicate = m.entries.has(key) || m.terminals.has(key);

      if (m.throwOnSet && wouldHydrate) {
        expect(() => r.client.admit(this.metadata)).toThrow();
        m.storageError = true;
      } else {
        if (wouldHydrate) {
          m.ready = true;
          m.storageError = false;
        }
        if (actorHasUnresolved || duplicate) {
          expect(() => r.client.admit(this.metadata)).toThrow();
        } else if (m.throwOnSet) {
          expect(() => r.client.admit(this.metadata)).toThrow();
          m.storageError = true;
        } else {
          const admitted = r.client.admit(this.metadata);
          m.entries.set(key, {
            metadata: admitted,
            status: "PENDING",
            absent: false,
          });
          m.knownMetadata.push(admitted);
        }
      }
      assertClientMatchesModel(m, r);
    }
    toString = () => `Admit(${this.metadata.actorId}:${this.metadata.id.slice(0, 6)})`;
  }

  class DetachOwnerCmd implements fc.Command<IntentModel, IntentReal> {
    constructor(readonly index: number) {}
    check = (m: Readonly<IntentModel>) => m.knownMetadata.length > 0;
    run(m: IntentModel, r: IntentReal) {
      const meta = m.knownMetadata[this.index % m.knownMetadata.length]!;
      const key = entryKey(meta);
      const detach = r.client.register(meta, {
        canRetry: () => false,
        retry: async () => undefined,
        canRefresh: () => false,
        accept: async () => undefined,
        stop: async () => undefined,
        refresh: async () => undefined,
      });
      detach();
      const entry = m.entries.get(key);
      if (entry?.status === "PENDING") {
        entry.status = "UNKNOWN";
      }
      assertClientMatchesModel(m, r);
    }
    toString = () => `DetachOwner(${this.index})`;
  }

  class MarkUnknownCmd implements fc.Command<IntentModel, IntentReal> {
    constructor(readonly index: number) {}
    check = (m: Readonly<IntentModel>) => m.knownMetadata.length > 0;
    run(m: IntentModel, r: IntentReal) {
      const meta = m.knownMetadata[this.index % m.knownMetadata.length]!;
      const key = entryKey(meta);
      const entry = m.entries.get(key);
      if (!entry && !m.terminals.has(key)) {
        expect(() => r.client.unknown(meta)).toThrow();
      } else {
        r.client.unknown(meta);
        if (entry && (entry.status === "PENDING" || entry.status === "UNKNOWN")) {
          entry.status = "UNKNOWN";
        }
      }
      assertClientMatchesModel(m, r);
    }
    toString = () => `MarkUnknown(${this.index})`;
  }

  class ResolveCmd implements fc.Command<IntentModel, IntentReal> {
    constructor(
      readonly index: number,
      readonly outcome: "NOT_RECORDED" | "ACCEPTED" | "STOPPED",
      readonly replayed: boolean,
    ) {}
    check = (m: Readonly<IntentModel>) => m.knownMetadata.length > 0;
    run(m: IntentModel, r: IntentReal) {
      const meta = m.knownMetadata[this.index % m.knownMetadata.length]!;
      const key = entryKey(meta);
      const receipt =
        this.outcome === "NOT_RECORDED"
          ? { status: "NOT_RECORDED" as const, version: 1 as const, intentId: meta.id }
          : this.outcome === "ACCEPTED"
            ? makeAcceptedReceipt(meta, this.replayed)
            : makeStoppedReceipt(meta);
      const entry = m.entries.get(key);
      const existingTerminal = m.terminals.get(key);
      if (!entry && !existingTerminal) {
        expect(() => r.client.resolve(meta, receipt)).toThrow();
      } else {
        const result = r.client.resolve(meta, receipt);
        if (existingTerminal) {
          // Absorbing terminal invariant: historical terminal always wins.
          expect(result.status).toBe(existingTerminal);
        } else if (entry && (entry.status === "PENDING" || entry.status === "UNKNOWN")) {
          if (this.outcome === "NOT_RECORDED") {
            entry.status = "UNKNOWN";
            entry.absent = true;
            expect(result.status).toBe("NOT_RECORDED");
          } else {
            entry.status = this.outcome;
            entry.absent = false;
            m.terminals.set(key, this.outcome);
            expect(result.status).toBe(this.outcome);
          }
        }
      }
      assertClientMatchesModel(m, r);
    }
    toString = () => `Resolve(${this.index},${this.outcome})`;
  }

  class DismissCmd implements fc.Command<IntentModel, IntentReal> {
    constructor(readonly index: number) {}
    check = (m: Readonly<IntentModel>) => m.knownMetadata.length > 0;
    run(m: IntentModel, r: IntentReal) {
      const meta = m.knownMetadata[this.index % m.knownMetadata.length]!;
      const key = entryKey(meta);
      const entry = m.entries.get(key);
      if (!entry || entry.status === "PENDING" || entry.status === "UNKNOWN") {
        expect(() => r.client.dismiss(meta)).toThrow();
      } else if (m.throwOnSet) {
        expect(() => r.client.dismiss(meta)).toThrow();
        m.storageError = true;
      } else {
        r.client.dismiss(meta);
        m.entries.delete(key);
      }
      assertClientMatchesModel(m, r);
    }
    toString = () => `Dismiss(${this.index})`;
  }

  it("enforces single-unresolved-per-actor, monotonic terminal absorption, and storage atomicity across arbitrary command sequences", () => {
    const actorArb = fc.constantFrom("actor-a", "actor-b", "actor-c");
    const metadataArb: fc.Arbitrary<TranslationIntentMetadata> = fc.record({
      id: uuidV4Arb,
      actorId: actorArb,
      operation: fc.constantFrom(...TRANSLATION_OPERATIONS),
      mode: fc.constantFrom(...TRANSLATION_MODES),
    });

    const commandArb = fc.commands(
      [
        fc.constant(new HydrateCleanCmd()),
        fc.boolean().map((b) => new ToggleQuotaCmd(b)),
        metadataArb.map((meta) => new AdmitCmd(meta)),
        fc.nat({ max: 10 }).map((i) => new DetachOwnerCmd(i)),
        fc.nat({ max: 10 }).map((i) => new MarkUnknownCmd(i)),
        fc
          .tuple(
            fc.nat({ max: 10 }),
            fc.constantFrom(
              "NOT_RECORDED" as const,
              "ACCEPTED" as const,
              "STOPPED" as const,
            ),
            fc.boolean(),
          )
          .map(([i, outcome, replayed]) => new ResolveCmd(i, outcome, replayed)),
        fc.nat({ max: 10 }).map((i) => new DismissCmd(i)),
      ],
      { maxCommands: 30 },
    );

    fc.assert(
      fc.property(commandArb, (cmds) => {
        let shouldThrow = false;
        const base = createMemoryStorage();
        const storage: Storage & {
          rawMap: Map<string, string>;
          setThrow: (flag: boolean) => void;
        } = {
          rawMap: base.rawMap,
          get length() {
            return base.length;
          },
          clear: () => base.clear(),
          getItem: (k: string) => base.getItem(k),
          key: (index: number) => base.key(index),
          removeItem: (k: string) => base.removeItem(k),
          setThrow(flag: boolean) {
            shouldThrow = flag;
          },
          setItem(k: string, v: string) {
            if (shouldThrow) throw new Error("QuotaExceededError");
            base.setItem(k, v);
          },
        };
        const model: IntentModel = {
          ready: false,
          storageError: false,
          throwOnSet: false,
          entries: new Map(),
          terminals: new Map(),
          knownMetadata: [],
        };
        const real: IntentReal = {
          client: createTranslationIntentClient(() => storage),
          storage,
        };
        fc.modelRun(() => ({ model, real }), cmds);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("hydrate() is strictly atomic: duplicate or quota-failing payloads never leak partial entries into memory or later storage", () => {
    fc.assert(
      fc.property(
        uuidV4Arb,
        fc.constantFrom(...TRANSLATION_OPERATIONS),
        fc.constantFrom(...TRANSLATION_MODES),
        (id, operation, mode) => {
          const valid = { id, actorId: "actor-1", operation, mode };
          // Case A: duplicate identity in storage fails atomically without mutating in-memory entries.
          const dupStorage = createMemoryStorage();
          dupStorage.setItem(
            TRANSLATION_INTENT_STORAGE_KEY,
            JSON.stringify([valid, valid]),
          );
          const clientA = createTranslationIntentClient(() => dupStorage);
          clientA.hydrate();
          expect(clientA.getSnapshot().storageError).toBe(true);
          expect(clientA.getSnapshot().ready).toBe(false);
          expect(clientA.getSnapshot().entries).toEqual([]);

          // After repairing storage to empty, previously rejected duplicate must NOT resurrect.
          dupStorage.setItem(TRANSLATION_INTENT_STORAGE_KEY, "[]");
          clientA.hydrate();
          expect(clientA.getSnapshot().ready).toBe(true);
          expect(clientA.getSnapshot().storageError).toBe(false);
          expect(clientA.getSnapshot().entries).toEqual([]);
          expect(dupStorage.getItem(TRANSLATION_INTENT_STORAGE_KEY)).toBe("[]");

          // Case B: quota failure during hydrate persist() must not leave valid record leaked in memory.
          const quotaStorage = createMemoryStorage({ throwOnSet: true });
          quotaStorage.rawMap.set(
            TRANSLATION_INTENT_STORAGE_KEY,
            JSON.stringify([valid]),
          );
          const clientB = createTranslationIntentClient(() => quotaStorage);
          clientB.hydrate();
          expect(clientB.getSnapshot().storageError).toBe(true);
          expect(clientB.getSnapshot().entries).toEqual([]);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("parseTranslationIntentReceipt & parseTranslationAuthorityProof fail closed on mismatched/corrupt/prototype inputs", () => {
    fc.assert(
      fc.property(
        uuidV4Arb,
        uuidV4Arb,
        fc.constantFrom(...TRANSLATION_OPERATIONS),
        fc.constantFrom(...TRANSLATION_MODES),
        prototypeKeyArb,
        (idA, idB, operation, mode, protoKey) => {
          const meta: TranslationIntentMetadata = {
            id: idA,
            actorId: "actor-1",
            operation,
            mode,
          };
          const good = makeAcceptedReceipt(meta, false);
          expect(parseTranslationIntentReceipt(meta, good)).toEqual(good);

          // Mismatched intentId or wrong mode/outcome always throws.
          if (idA !== idB) {
            expect(() =>
              parseTranslationIntentReceipt(meta, { ...good, intentId: idB }),
            ).toThrow();
          }
          expect(() =>
            parseTranslationIntentReceipt(meta, {
              ...good,
              acceptedAt: new Date("invalid"),
            }),
          ).toThrow();
          expect(() =>
            parseTranslationIntentReceipt(meta, {
              ...good,
              draftId: mode === "DRAFT" ? null : "unexpected-draft",
            }),
          ).toThrow();

          // Authority proof rejects extra/prototype keys and empty actorId.
          expect(() =>
            parseTranslationAuthorityProof({
              actorId: "actor-1",
              mode,
              canSubmit: true,
              [protoKey]: "injected",
            }),
          ).toThrow();
          expect(() =>
            parseTranslationAuthorityProof({
              actorId: "",
              mode,
              canSubmit: true,
            }),
          ).toThrow();
          expect(
            isTranslationAuthorityError({ data: { code: "FORBIDDEN" } }),
          ).toBe(true);
          expect(
            isTranslationAuthorityError({ data: { code: "UNAUTHORIZED" } }),
          ).toBe(true);
          expect(
            isTranslationAuthorityError({ data: { code: "BAD_REQUEST" } }),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

describe("2. NotificationPreferencePatchDraft stateful multi-tab & background-refetch model (fc.commands)", () => {
  const subsetCategories = notificationCategories.slice(0, 5);
  const categoryArb = fc.constantFrom(...subsetCategories);

  function buildSnapshot(
    rows: readonly NotificationPreferenceRowSnapshot[],
    emailEnabled: boolean,
    emailSecondaryRecipients: boolean,
    emailLocale: "en" | "zh",
  ): NotificationPreferencesServerSnapshot {
    return {
      categories: rows.map((r) => ({ ...r })),
      emailEnabled,
      emailSecondaryRecipients,
      emailLocale,
    };
  }

  const rowArb = (
    category: NotificationCategory,
  ): fc.Arbitrary<NotificationPreferenceRowSnapshot> =>
    fc.record({
      category: fc.constant(category),
      badgeEnabled: fc.boolean(),
      emailEnabled: fc.boolean(),
      badgeAvailable: fc.boolean(),
      emailEditable: fc.boolean(),
      badgeLocked: fc.boolean(),
      emailLocked: fc.boolean(),
      permitted: fc.boolean(),
    });

  const serverSnapshotArb: fc.Arbitrary<NotificationPreferencesServerSnapshot> =
    fc
      .tuple(
        fc.tuple(...subsetCategories.map((c) => rowArb(c))),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("en" as const, "zh" as const),
      )
      .map(([rows, emailEnabled, emailSecondaryRecipients, emailLocale]) =>
        buildSnapshot(rows, emailEnabled, emailSecondaryRecipients, emailLocale),
      );

  type PrefModel = {
    server: NotificationPreferencesServerSnapshot;
    initialLocks: ReturnType<typeof captureNotificationLocks> | null;
    // Expected displayed overrides ONLY when user explicitly diverged from server.
    userEditedBadge: Map<NotificationCategory, boolean>;
    userEditedEmail: Map<NotificationCategory, boolean>;
    userEditedSecondary?: boolean;
    userEditedLocale?: "en" | "zh";
  };
  type PrefReal = {
    server: NotificationPreferencesServerSnapshot;
    draft: NotificationPreferencePatchDraft | null;
  };

  function assertPrefInvariants(m: PrefModel, r: PrefReal) {
    const displayed = resolveDisplayedNotificationPreferences(r.server, r.draft);
    const payload = buildSetNotificationPreferencesPayload(r.server, r.draft);

    // 1. Expected locks remain pinned to the locks captured when the draft first opened.
    if (m.initialLocks !== null) {
      expect(displayed.expectedLocks).toEqual(m.initialLocks);
      expect(payload.expectedLocks).toEqual(m.initialLocks);
    }

    // 2. Displayed values reflect edited fields and live server values for untouched fields.
    for (const row of r.server.categories) {
      const shown = displayed.categories.find(
        (item) => item.category === row.category,
      )!;
      const expectedBadge = m.userEditedBadge.has(row.category)
        ? m.userEditedBadge.get(row.category)!
        : row.badgeEnabled;
      const expectedEmail = m.userEditedEmail.has(row.category)
        ? m.userEditedEmail.get(row.category)!
        : row.emailEnabled;
      expect(shown.badgeEnabled).toBe(expectedBadge);
      expect(shown.emailEnabled).toBe(expectedEmail);

      // 3. Payload MUST NEVER emit edits to locked, unavailable, or non-permitted channels.
      const patch = payload.categories.find(
        (item) => item.category === row.category,
      );
      const allowed = row.permitted !== false;
      const canEditBadge = allowed && row.badgeAvailable && !row.badgeLocked;
      const canEditEmail = allowed && row.emailEditable && !row.emailLocked;
      if (patch?.badgeEnabled !== undefined) {
        expect(canEditBadge).toBe(true);
        expect(patch.expectedBadgeEnabled).toBeDefined();
      }
      if (patch?.emailEnabled !== undefined) {
        expect(canEditEmail).toBe(true);
        expect(patch.expectedEmailEnabled).toBeDefined();
      }
    }

    // 4. Secondary recipients patch is omitted whenever account email delivery is disabled.
    if (!r.server.emailEnabled) {
      expect(payload.emailSecondaryRecipients).toBeUndefined();
      expect(payload.expectedEmailSecondaryRecipients).toBeUndefined();
    }
    expect(displayed.emailSecondaryRecipients).toBe(
      m.userEditedSecondary ?? r.server.emailSecondaryRecipients,
    );
    expect(displayed.emailLocale).toBe(
      m.userEditedLocale ?? r.server.emailLocale,
    );
  }

  class EditChannelCmd implements fc.Command<PrefModel, PrefReal> {
    constructor(
      readonly category: NotificationCategory,
      readonly channel: "badgeEnabled" | "emailEnabled",
      readonly value: boolean,
    ) {}
    check = () => true;
    run(m: PrefModel, r: PrefReal) {
      m.initialLocks ??= captureNotificationLocks(r.server.categories);
      r.draft = editNotificationCategoryChannel(
        r.server,
        r.draft,
        this.category,
        this.channel,
        this.value,
      );
      const row = r.server.categories.find((c) => c.category === this.category)!;
      const map =
        this.channel === "badgeEnabled" ? m.userEditedBadge : m.userEditedEmail;
      if (row[this.channel] === this.value) {
        map.delete(this.category);
      } else {
        map.set(this.category, this.value);
      }
      assertPrefInvariants(m, r);
    }
    toString = () => `EditChannel(${this.category}.${this.channel}=${this.value})`;
  }

  class EditBatchCmd implements fc.Command<PrefModel, PrefReal> {
    constructor(readonly choices: readonly NotificationPreferenceChoiceValue[]) {}
    check = () => true;
    run(m: PrefModel, r: PrefReal) {
      m.initialLocks ??= captureNotificationLocks(r.server.categories);
      // Applying a batch (even with duplicate categories!) MUST match applying
      // `editNotificationCategoryChoice` sequentially in order.
      let sequential = r.draft;
      for (const choice of this.choices) {
        sequential = editNotificationCategoryChoice(r.server, sequential, choice);
      }
      r.draft = editNotificationCategoryBatch(r.server, r.draft, this.choices);
      expect(r.draft).toEqual(sequential);

      for (const choice of this.choices) {
        const row = r.server.categories.find(
          (c) => c.category === choice.category,
        )!;
        const displayedBadge = m.userEditedBadge.has(choice.category)
          ? m.userEditedBadge.get(choice.category)!
          : row.badgeEnabled;
        if (displayedBadge !== choice.badgeEnabled) {
          if (row.badgeEnabled === choice.badgeEnabled) {
            m.userEditedBadge.delete(choice.category);
          } else {
            m.userEditedBadge.set(choice.category, choice.badgeEnabled);
          }
        }
        const displayedEmail = m.userEditedEmail.has(choice.category)
          ? m.userEditedEmail.get(choice.category)!
          : row.emailEnabled;
        if (displayedEmail !== choice.emailEnabled) {
          if (row.emailEnabled === choice.emailEnabled) {
            m.userEditedEmail.delete(choice.category);
          } else {
            m.userEditedEmail.set(choice.category, choice.emailEnabled);
          }
        }
      }
      assertPrefInvariants(m, r);
    }
    toString = () => `EditBatch(${this.choices.length})`;
  }

  class EditSecondaryCmd implements fc.Command<PrefModel, PrefReal> {
    constructor(readonly value: boolean) {}
    check = () => true;
    run(m: PrefModel, r: PrefReal) {
      m.initialLocks ??= captureNotificationLocks(r.server.categories);
      r.draft = editSecondaryRecipients(r.server, r.draft, this.value);
      m.userEditedSecondary =
        this.value === r.server.emailSecondaryRecipients
          ? undefined
          : this.value;
      assertPrefInvariants(m, r);
    }
    toString = () => `EditSecondary(${this.value})`;
  }

  class EditLocaleCmd implements fc.Command<PrefModel, PrefReal> {
    constructor(readonly rawLocale: string) {}
    check = () => true;
    run(m: PrefModel, r: PrefReal) {
      m.initialLocks ??= captureNotificationLocks(r.server.categories);
      r.draft = editEmailLocale(r.server, r.draft, this.rawLocale);
      const normalized = this.rawLocale === "zh" ? "zh" : "en";
      m.userEditedLocale =
        normalized === r.server.emailLocale ? undefined : normalized;
      assertPrefInvariants(m, r);
    }
    toString = () => `EditLocale(${this.rawLocale})`;
  }

  class ServerRefetchCmd implements fc.Command<PrefModel, PrefReal> {
    constructor(readonly nextServer: NotificationPreferencesServerSnapshot) {}
    check = () => true;
    run(m: PrefModel, r: PrefReal) {
      m.server = this.nextServer;
      r.server = this.nextServer;
      assertPrefInvariants(m, r);
    }
    toString = () => "ServerRefetch";
  }

  it("maintains sparse patch isolation, lock gating, and duplicate-category batch equivalence under interleaved server refetches", () => {
    const choiceArb: fc.Arbitrary<NotificationPreferenceChoiceValue> = fc.record({
      category: categoryArb,
      badgeEnabled: fc.boolean(),
      emailEnabled: fc.boolean(),
    });
    const cmdsArb = fc.commands(
      [
        fc
          .tuple(
            categoryArb,
            fc.constantFrom("badgeEnabled" as const, "emailEnabled" as const),
            fc.boolean(),
          )
          .map(([cat, ch, val]) => new EditChannelCmd(cat, ch, val)),
        fc
          .array(choiceArb, { minLength: 1, maxLength: 6 })
          .map((choices) => new EditBatchCmd(choices)),
        fc.boolean().map((v) => new EditSecondaryCmd(v)),
        fc
          .constantFrom("en", "zh", "fr", "zh-CN", "")
          .map((loc) => new EditLocaleCmd(loc)),
        serverSnapshotArb.map((snap) => new ServerRefetchCmd(snap)),
      ],
      { maxCommands: 25 },
    );

    fc.assert(
      fc.property(serverSnapshotArb, cmdsArb, (initialServer, cmds) => {
        const model: PrefModel = {
          server: initialServer,
          initialLocks: null,
          userEditedBadge: new Map(),
          userEditedEmail: new Map(),
        };
        const real: PrefReal = {
          server: initialServer,
          draft: null,
        };
        fc.modelRun(() => ({ model, real }), cmds);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("3. Idle-poll backoff state machine & scheduled refresh boundary invariants", () => {
  type BackoffModel = {
    attempt: number;
    lastUpdatedAt: number;
  };
  type BackoffReal = {
    state: InFlightDeliveryBackoffState;
  };

  class StepBackoffCmd implements fc.Command<BackoffModel, BackoffReal> {
    constructor(
      readonly status: "PENDING" | "SENDING" | "SENT" | "FAILED" | null,
      readonly updatedAt: number,
      readonly hidden: boolean,
      readonly idle: boolean,
    ) {}
    check = () => true;
    run(m: BackoffModel, r: BackoffReal) {
      const { next, delay } = stepInFlightDeliveryBackoff({
        previous: r.state,
        status: this.status,
        updatedAt: this.updatedAt,
        hidden: this.hidden,
        idle: this.idle,
      });
      r.state = next;
      const inFlight = this.status === "PENDING" || this.status === "SENDING";
      if (!inFlight) {
        m.attempt = 0;
        m.lastUpdatedAt = 0;
        expect(delay).toBe(false);
      } else if (this.hidden || this.idle) {
        m.attempt = 0;
        if (this.updatedAt > 0) m.lastUpdatedAt = this.updatedAt;
        expect(delay).toBe(false);
      } else {
        if (this.updatedAt > 0 && this.updatedAt !== m.lastUpdatedAt) {
          if (m.lastUpdatedAt > 0) {
            m.attempt = Math.min(
              m.attempt + 1,
              IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS.length - 1,
            );
          }
          m.lastUpdatedAt = this.updatedAt;
        }
        expect(delay).toBe(IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS[m.attempt]);
      }
      expect(r.state).toEqual({
        attempt: m.attempt,
        lastUpdatedAt: m.lastUpdatedAt,
      });
    }
    toString = () =>
      `StepBackoff(${String(this.status)},u=${this.updatedAt},h=${this.hidden},i=${this.idle})`;
  }

  it("stepInFlightDeliveryBackoff advances only on distinct positive updatedAt and resets on hidden/idle/terminal", () => {
    const cmdsArb = fc.commands(
      [
        fc
          .tuple(
            fc.constantFrom(
              "PENDING" as const,
              "SENDING" as const,
              "SENT" as const,
              "FAILED" as const,
              null,
            ),
            fc.integer({ min: 0, max: 5 }),
            fc.boolean(),
            fc.boolean(),
          )
          .map(([s, u, h, i]) => new StepBackoffCmd(s, u, h, i)),
      ],
      { maxCommands: 30 },
    );
    fc.assert(
      fc.property(cmdsArb, (cmds) => {
        const model: BackoffModel = { attempt: 0, lastUpdatedAt: 0 };
        const real: BackoffReal = { state: { attempt: 0, lastUpdatedAt: 0 } };
        fc.modelRun(() => ({ model, real }), cmds);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("computeIdlePollInterval & computeScheduledRefreshBoundaryDelayMs enforce 0-req/hr when hidden/idle and 32-bit timer safety", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.oneof(
          fc.double({ min: -10_000, max: 600_000 }),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
        ),
        (enabled, hidden, idle, activeIntervalMs) => {
          const interval = computeIdlePollInterval({
            enabled,
            hidden,
            idle,
            activeIntervalMs,
          });
          if (!enabled || hidden || idle || !Number.isFinite(activeIntervalMs) || activeIntervalMs <= 0) {
            expect(interval).toBe(false);
          } else {
            expect(interval).toBe(activeIntervalMs);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.constantFrom("SCHEDULED", "COMPLETED", "CANCELLED", null),
        fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
        fc.integer({ min: -1_000_000, max: 10 * MAX_SCHEDULED_WAKEUP_DELAY_MS }),
        fc.boolean(),
        fc.boolean(),
        (state, nowMs, offsetMs, hidden, idle) => {
          const executeAt = new Date(nowMs + offsetMs);
          const delay = computeScheduledRefreshBoundaryDelayMs({
            state,
            executeAt,
            nowMs,
            hidden,
            idle,
          });
          const pollInterval = computeScheduledRefreshPollInterval({
            state,
            executeAt,
            nowMs,
            hidden,
            idle,
          });

          if (state !== "SCHEDULED" || hidden || idle) {
            expect(delay).toBeNull();
            expect(pollInterval).toBe(false);
            return;
          }
          if (offsetMs <= 0) {
            expect(delay).toBeNull();
            expect(pollInterval).toBe(30_000);
            return;
          }
          expect(delay).not.toBeNull();
          expect(delay!).toBeGreaterThanOrEqual(1);
          expect(delay!).toBeLessThanOrEqual(MAX_SCHEDULED_WAKEUP_DELAY_MS);
          // 32-bit signed setTimeout overflow safety
          expect(delay!).toBeLessThan(2_147_483_647);

          if (offsetMs > SCHEDULED_REFRESH_POLL_WINDOW_MS) {
            expect(pollInterval).toBe(false);
            // Stepping by `delay` moves strictly closer to (or lands exactly on) the 5-min window boundary.
            const nextOffset = offsetMs - delay!;
            expect(nextOffset).toBeGreaterThanOrEqual(
              SCHEDULED_REFRESH_POLL_WINDOW_MS,
            );
            expect(nextOffset).toBeLessThan(offsetMs);
          } else {
            expect(pollInterval).toBe(30_000);
            expect(delay).toBe(offsetMs);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Non-finite attempt clamps safely to step 0.
    expect(
      computeInFlightDeliveryBackoffMs({
        status: "PENDING",
        attempt: Number.NaN,
        hidden: false,
        idle: false,
      }),
    ).toBe(IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS[0]);
    expect(
      computeInFlightDeliveryBackoffMs({
        status: "SENDING",
        attempt: Number.POSITIVE_INFINITY,
        hidden: false,
        idle: false,
      }),
    ).toBe(IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS[0]);
  });
});

describe("4. Gate query params, prototype-safe viewFields, view storage state machine, abort transport & QueryClient policies", () => {
  const presentationKeyArb = fc.constantFrom(...PRESENTATION_ONLY_QUERY_PARAMS);
  const semanticKeyArb = fc.oneof(
    fc.constantFrom("tab", "view", "panel", "request", "status", "id", "token"),
    prototypeKeyArb,
  );
  const paramValArb = safeIdArb(0, 12);

  it("hasOnlyPresentationQueryChanges is reflexive-false, symmetric, order-invariant, and fail-closed on semantic/prototype keys", () => {
    const pairArb = fc.array(
      fc.tuple(fc.oneof(presentationKeyArb, semanticKeyArb), paramValArb),
      { maxLength: 6 },
    );
    fc.assert(
      fc.property(pairArb, fc.boolean(), (pairs, leadingQ) => {
        const searchA =
          (leadingQ ? "?" : "") + new URLSearchParams(pairs).toString();
        const searchSameReversed = new URLSearchParams(
          [...pairs].reverse(),
        ).toString();
        expect(hasOnlyPresentationQueryChanges(searchA, searchA)).toBe(false);
        // Same keys with distinct values order-check only when keys are unique
        const uniqueKeys = new Set(pairs.map(([k]) => k));
        if (uniqueKeys.size === pairs.length) {
          expect(
            hasOnlyPresentationQueryChanges(searchA, searchSameReversed),
          ).toBe(false);
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Symmetry and fail-closed semantic detection
    fc.assert(
      fc.property(
        pairArb,
        presentationKeyArb,
        semanticKeyArb,
        paramValArb,
        (basePairs, presKey, semKey, val) => {
          const base = new URLSearchParams(basePairs);
          const presNext = new URLSearchParams(basePairs);
          presNext.set(presKey, `${val}_changed`);
          const baseStr = base.toString();
          const presStr = presNext.toString();
          expect(hasOnlyPresentationQueryChanges(baseStr, presStr)).toBe(
            hasOnlyPresentationQueryChanges(presStr, baseStr),
          );
          if (base.getAll(presKey).join("\0") !== presNext.getAll(presKey).join("\0")) {
            expect(hasOnlyPresentationQueryChanges(baseStr, presStr)).toBe(true);
          }

          // Any mutation to a semantic or prototype key MUST return false (fail closed).
          const semNext = new URLSearchParams(basePairs);
          semNext.set(semKey, `${val}_semantic`);
          if (base.getAll(semKey).join("\0") !== semNext.getAll(semKey).join("\0")) {
            expect(
              hasOnlyPresentationQueryChanges(baseStr, semNext.toString()),
            ).toBe(false);
            expect(
              hasOnlyPresentationQueryChanges(semNext.toString(), baseStr),
            ).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("viewFields never leaks Object.prototype properties for missing fields named constructor/toString/valueOf/hasOwnProperty", () => {
    fc.assert(
      fc.property(prototypeKeyArb, (key) => {
        const observed: unknown[] = [];
        const fields: Record<string, (v: unknown) => string | undefined> = {
          [key]: (raw: unknown) => {
            observed.push(raw);
            return typeof raw === "string" ? raw : undefined;
          },
        };
        const parser = viewFields(fields);
        // Empty object does NOT own `key`, so parser MUST receive `undefined` (never a prototype function).
        expect(parser({})).toBeUndefined();
        expect(observed).toEqual([undefined]);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("writeViewState / readViewState / clearOtherViewIdentities enforce 100-entry bound and identity isolation under quota faults (fc.commands)", () => {
    type StorageModel = {
      throwOnSet: boolean;
    };
    type StorageReal = {
      storage: ReturnType<typeof createMemoryStorage> & {
        setThrow: (f: boolean) => void;
      };
    };

    class WriteCmd implements fc.Command<StorageModel, StorageReal> {
      constructor(
        readonly identity: string,
        readonly slot: number,
        readonly value: ViewState,
      ) {}
      check = () => true;
      run(m: StorageModel, r: StorageReal) {
        const key = viewStateKey(this.identity, "/admin", `v-${this.slot}`, "");
        const beforeKeys = new Set(r.storage.rawMap.keys());
        writeViewState(r.storage, key, this.value);
        const viewKeys = [...r.storage.rawMap.keys()].filter((k) =>
          k.startsWith(VIEW_STATE_PREFIX),
        );
        expect(viewKeys.length).toBeLessThanOrEqual(100);
        if (m.throwOnSet) {
          // On quota error, only the failed key may be removed; unrelated keys stay intact.
          expect(r.storage.getItem(key)).toBeNull();
          for (const k of beforeKeys) {
            if (k !== key) expect(r.storage.rawMap.has(k)).toBe(true);
          }
        } else {
          expect(readViewState(r.storage, key)).toEqual(this.value);
        }
      }
      toString = () => `Write(${this.identity},${this.slot})`;
    }

    class ClearOthersCmd implements fc.Command<StorageModel, StorageReal> {
      constructor(readonly keepIdentity: string) {}
      check = () => true;
      run(_m: StorageModel, r: StorageReal) {
        clearOtherViewIdentities(r.storage, this.keepIdentity);
        for (const k of r.storage.rawMap.keys()) {
          if (!k.startsWith(VIEW_STATE_PREFIX)) continue;
          const tuple = JSON.parse(k.slice(VIEW_STATE_PREFIX.length)) as unknown[];
          expect(tuple[0]).toBe(this.keepIdentity);
        }
      }
      toString = () => `ClearOthers(${this.keepIdentity})`;
    }

    class SetQuotaCmd implements fc.Command<StorageModel, StorageReal> {
      constructor(readonly flag: boolean) {}
      check = () => true;
      run(m: StorageModel, r: StorageReal) {
        m.throwOnSet = this.flag;
        r.storage.setThrow(this.flag);
      }
      toString = () => `SetQuota(${this.flag})`;
    }

    const identityArb = fc.constantFrom("id-1", "id-2");
    const smallViewArb: fc.Arbitrary<ViewState> = fc.oneof(
      fc.string({ maxLength: 20 }),
      fc.integer({ min: 0, max: 500 }),
      fc.boolean(),
      fc.record({ page: fc.integer({ min: 0, max: 100 }), q: fc.string({ maxLength: 10 }) }),
    );
    const cmdsArb = fc.commands(
      [
        fc
          .tuple(identityArb, fc.integer({ min: 0, max: 115 }), smallViewArb)
          .map(([id, slot, val]) => new WriteCmd(id, slot, val)),
        identityArb.map((id) => new ClearOthersCmd(id)),
        fc.boolean().map((f) => new SetQuotaCmd(f)),
      ],
      { maxCommands: 40 },
    );

    fc.assert(
      fc.property(cmdsArb, (cmds) => {
        let throwOnSet = false;
        const base = createMemoryStorage();
        const storage: Storage & {
          rawMap: Map<string, string>;
          setThrow: (f: boolean) => void;
        } = {
          rawMap: base.rawMap,
          get length() {
            return base.length;
          },
          clear: () => base.clear(),
          getItem: (k: string) => base.getItem(k),
          key: (index: number) => base.key(index),
          removeItem: (k: string) => base.removeItem(k),
          setThrow(f: boolean) {
            throwOnSet = f;
          },
          setItem(k: string, v: string) {
            if (throwOnSet) throw new Error("QuotaExceededError");
            base.setItem(k, v);
          },
        };
        fc.modelRun(
          () => ({ model: { throwOnSet: false }, real: { storage } }),
          cmds,
        );
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("parseLandingEditorView, isStudentAbortReceiptPost, studentAbortReasonHash, retryQuery & isAdminSaveMutation satisfy strict boundaries", async () => {
    // Landing editor view allowlist
    expect(parseLandingEditorView("pages")).toBe("pages");
    expect(parseLandingEditorView("sections")).toBe("sections");
    fc.assert(
      fc.property(
        fc.anything().filter((v) => v !== "pages" && v !== "sections"),
        (other) => {
          expect(parseLandingEditorView(other)).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Abort receipt transport boundary
    fc.assert(
      fc.property(
        fc.constantFrom("GET", "POST", "PUT", "DELETE", "PATCH"),
        fc.constantFrom(
          `/api/trpc/${studentAbortReceiptPath}`,
          `/api/trpc/${studentAbortReceiptPath}/extra`,
          `/api/trpc/studentWorkflow.recall`,
          `/api/trpc/${studentAbortReceiptPath.toUpperCase()}`,
        ),
        fc.constantFrom("", "?batch=1", "?batch=0", "?foo=bar"),
        (method, pathname, query) => {
          const ok = isStudentAbortReceiptPost({
            method,
            url: `https://example.test${pathname}${query}`,
          });
          const expected =
            method === "POST" &&
            pathname === `/api/trpc/${studentAbortReceiptPath}` &&
            query !== "?batch=1";
          expect(ok).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // studentAbortReasonHash: deterministic 64-hex SHA-256 & trim-invariant
    await fc.assert(
      fc.asyncProperty(
        fc.string({ maxLength: 60 }),
        fc.constantFrom("", " ", "  \t\n "),
        async (reason, pad) => {
          const h1 = await studentAbortReasonHash(reason);
          const h2 = await studentAbortReasonHash(`${pad}${reason}${pad}`);
          expect(h1).toMatch(/^[0-9a-f]{64}$/);
          expect(h1).toBe(h2);
        },
      ),
      { numRuns: 20 },
    );

    // QueryClient retryQuery & isAdminSaveMutation policies
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10 }),
        fc.constantFrom(
          "UNAUTHORIZED",
          "FORBIDDEN",
          "PRECONDITION_FAILED",
          "INTERNAL_SERVER_ERROR",
          "TIMEOUT",
        ),
        (failureCount, code) => {
          const err = Object.assign(new TRPCClientError("fail"), {
            data: { code },
          });
          const shouldRetry = retryQuery(failureCount, err);
          if (
            code === "UNAUTHORIZED" ||
            code === "FORBIDDEN" ||
            code === "PRECONDITION_FAILED"
          ) {
            expect(shouldRetry).toBe(false);
          } else {
            expect(shouldRetry).toBe(failureCount < 2);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Every NON_PREFIX_ADMIN_SAVE_OPERATIONS entry classifies as an admin save;
    // preparation-only account mutations and prototype keys never do.
    for (const op of NON_PREFIX_ADMIN_SAVE_OPERATIONS) {
      expect(isAdminSaveMutation([op.split(".")])).toBe(true);
    }
    expect(isAdminSaveMutation([["account", "requestEmailChange"]])).toBe(false);
    expect(
      isAdminSaveMutation([["account", "requestPasswordChangeCode"]]),
    ).toBe(false);
    expect(isAdminSaveMutation([["__proto__", "pollute"]])).toBe(false);
    expect(isAdminSaveMutation([["constructor", "save"]])).toBe(false);
    expect(isAdminSaveMutation(undefined)).toBe(false);
  });
});

describe("5. refreshAndRead serialization, error precedence, invalidateTuteeViews excludeKey & SSE relevance", () => {
  it("refreshAndRead serializes overlapping calls on the same key in FIFO order even when earlier calls reject", async () => {
    const client = createTestQueryClient();
    const queryKey = [["admin", "accounts"], { type: "query" }] as const;
    const events: string[] = [];
    const gates: Array<{ resolve: (v: string) => void; reject: (e: Error) => void }> = [];

    const target = {
      fetch: vi.fn((input: string) => {
        events.push(`start:${input}`);
        return new Promise<string>((resolve, reject) => {
          gates.push({
            resolve: (v) => {
              events.push(`end:${input}`);
              resolve(v);
            },
            reject: (e) => {
              events.push(`fail:${input}`);
              reject(e);
            },
          });
        });
      }),
    };

    const p1 = refreshAndRead(target, "first", [], { queryClient: client, queryKey });
    const p2 = refreshAndRead(target, "second", [], { queryClient: client, queryKey });
    const p3 = refreshAndRead(target, "third", [], { queryClient: client, queryKey });

    // Only `first` has started so far; `second` and `third` are serialized behind it.
    await Promise.resolve();
    expect(events).toEqual(["start:first"]);

    gates[0]!.reject(new Error("transient-1"));
    await expect(p1).rejects.toThrow("transient-1");

    // Once `first` settles (even rejected), `second` starts and `third` still waits.
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["start:first", "fail:first", "start:second"]);

    gates[1]!.resolve("v2");
    await expect(p2).resolves.toBe("v2");

    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([
      "start:first",
      "fail:first",
      "start:second",
      "end:second",
      "start:third",
    ]);

    gates[2]!.resolve("v3");
    await expect(p3).resolves.toBe("v3");
    client.clear();
  });

  it("refreshAndRead always prioritizes FORBIDDEN/UNAUTHORIZED over transient sibling or primary failures", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("FORBIDDEN", "UNAUTHORIZED"),
        fc.boolean(),
        async (authCode, denialOnSibling) => {
          const authErr = Object.assign(new Error("denied"), {
            data: { code: authCode },
          });
          const transientErr = new Error("502 Bad Gateway");
          let siblingSettled = false;

          const primary = {
            fetch: async () => {
              throw denialOnSibling ? transientErr : authErr;
            },
          };
          const sibling = async () => {
            await Promise.resolve();
            siblingSettled = true;
            throw denialOnSibling ? authErr : transientErr;
          };

          await expect(
            refreshAndRead(primary, undefined, [sibling]),
          ).rejects.toBe(authErr);
          expect(siblingSettled).toBe(true);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("invalidateTuteeViews honors excludeTuteesKey both when reportErrors is true and when reportErrors is false", async () => {
    for (const reportErrors of [false, true]) {
      const client = createTestQueryClient();
      const exactKey = [["admin", "tutees"], { type: "query" }] as const;
      const otherKey = [
        ["admin", "tutees"],
        { input: { page: 2 }, type: "query" },
      ] as const;
      const exactFn = vi.fn(async () => ["exact-refetched"]);
      const otherFn = vi.fn(async () => ["other-refetched"]);

      const exactObs = new QueryObserver(client, {
        queryKey: exactKey,
        queryFn: exactFn,
        initialData: ["exact-initial"],
        staleTime: Infinity,
      });
      const otherObs = new QueryObserver(client, {
        queryKey: otherKey,
        queryFn: otherFn,
        initialData: ["other-initial"],
        staleTime: Infinity,
      });
      const stops = [
        exactObs.subscribe(() => undefined),
        otherObs.subscribe(() => undefined),
      ];
      const noop: InvalidationTarget = { invalidate: async () => undefined };
      try {
        await invalidateTuteeViews(
          {
            admin: {
              tutees: {
                invalidate: (_input, filters, options) =>
                  client.invalidateQueries(
                    { queryKey: [["admin", "tutees"]], ...filters },
                    options,
                  ),
              },
              tuteeStats: noop,
              pairings: noop,
              accounts: noop,
            },
            tuteeHistory: noop,
          },
          { reportErrors, excludeTuteesKey: exactKey },
        );
        expect(exactFn).not.toHaveBeenCalled();
        expect(otherFn).toHaveBeenCalledTimes(1);
      } finally {
        for (const stop of stops) stop();
        client.clear();
      }
    }
  });

  it("invalidateAssignmentMatchingContext cancels before invalidating and tolerates optional missing branches", async () => {
    const order: string[] = [];
    await invalidateAssignmentMatchingContext({});
    await invalidateAssignmentMatchingContext({ admin: {} });
    await invalidateAssignmentMatchingContext({
      admin: {
        assignmentMatchingContext: {
          cancel: async () => {
            order.push("cancel");
          },
          invalidate: async () => {
            order.push("invalidate");
          },
        },
      },
    });
    expect(order).toEqual(["cancel", "invalidate"]);

    const client = createTestQueryClient();
    const boom = new Error("matching context unavailable");
    const obs = new QueryObserver(client, {
      queryKey: ["matching-context"],
      queryFn: async () => {
        throw boom;
      },
      initialData: { tutors: [] },
      staleTime: Infinity,
    });
    const stop = obs.subscribe(() => undefined);
    try {
      await expect(
        invalidateAssignmentMatchingContext(
          {
            admin: {
              assignmentMatchingContext: {
                cancel: async () => undefined,
                invalidate: (_input, filters, options) =>
                  client.invalidateQueries(
                    { queryKey: ["matching-context"], ...filters },
                    options,
                  ),
              },
            },
          },
          true,
        ),
      ).rejects.toBe(boom);
    } finally {
      stop();
      client.clear();
    }
  });

  it("settleRefreshes waits for all siblings and invalidateAndReport + isSseChangeRelevant obey fail-closed / fail-open invariants", async () => {
    // settleRefreshes isolates sync throws and awaits slow siblings before rethrowing first failure.
    let finishSlow!: () => void;
    const slow = new Promise<string>((resolve) => {
      finishSlow = () => resolve("slow-ok");
    });
    let slowDone = false;
    const err = new Error("sync-fail");
    const settled = settleRefreshes<string>([
      () => {
        throw err;
      },
      async () => {
        const res = await slow;
        slowDone = true;
        return res;
      },
    ]).catch((e: unknown) => e);
    await Promise.resolve();
    expect(slowDone).toBe(false);
    finishSlow();
    expect(await settled).toBe(err);
    expect(slowDone).toBe(true);

    // invalidateAndReport ignores pre-existing cached errors whose errorUpdateCount did not increase.
    const unchangedTarget: InvalidationTarget = {
      invalidate: async (_input, filters) => {
        filters?.predicate?.({
          state: { errorUpdateCount: 3, error: new Error("stale") },
        });
      },
    };
    await expect(invalidateAndReport(unchangedTarget)).resolves.toBeUndefined();

    // isSseChangeRelevant: fail-open on non-strings, empty, *, unknown, and prototype tokens;
    // filters interview/meeting/recurring-only subsets precisely.
    const interviewTokens = ["interviews", "tutorApplication", "interviewAssignment", "interviewVote", "approvalRequest"];
    const meetingTokens = ["meetings", "tutorMeeting", "meetingAttendance"];
    const recurringTokens = ["recurring", "pairing", "pairingGroup", "pairingTutee"];

    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.array(
          fc.constantFrom(...interviewTokens, ...meetingTokens, ...recurringTokens),
          { minLength: 1, maxLength: 6 },
        ),
        (includeInterviews, includeMeetings, includeRecurringSchedule, tokens) => {
          const payload = tokens.map((t) => ` ${t} `).join(",");
          const actual = isSseChangeRelevant(payload, {
            includeInterviews,
            includeMeetings,
            includeRecurringSchedule,
          });
          const expected = tokens.some(
            (t) =>
              (includeInterviews && interviewTokens.includes(t)) ||
              (includeMeetings && meetingTokens.includes(t)) ||
              (includeRecurringSchedule && recurringTokens.includes(t)),
          );
          expect(actual).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.constant(""),
          fc.constant("   ,  "),
          fc.constant("*"),
          fc.constant("tutoringSession"),
          prototypeKeyArb,
        ),
        (data) => {
          expect(
            isSseChangeRelevant(data, {
              includeInterviews: false,
              includeMeetings: false,
              includeRecurringSchedule: false,
            }),
          ).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});
