import { normalizeEmailLocale, type EmailLocale } from "./email-locale";
import type {
  NotificationCategory,
  NotificationLockValue,
} from "./notification-categories";

export type NotificationPreferenceRowSnapshot = {
  category: NotificationCategory;
  badgeEnabled: boolean;
  emailEnabled: boolean;
  badgeAvailable: boolean;
  emailEditable: boolean;
  badgeLocked?: boolean;
  emailLocked?: boolean;
  permitted?: boolean;
};

export type NotificationPreferencesServerSnapshot = {
  categories: NotificationPreferenceRowSnapshot[];
  emailEnabled: boolean;
  emailSecondaryRecipients: boolean;
  emailLocale: string;
};

export type NotificationBooleanEdit = {
  value: boolean;
  baseline: boolean;
};

export type NotificationLocaleEdit = {
  value: EmailLocale;
  baseline: EmailLocale;
};

export type NotificationCategoryDraftEdit = {
  badgeEnabled?: NotificationBooleanEdit;
  emailEnabled?: NotificationBooleanEdit;
};

/**
 * Sparse per-field draft for personal notification preferences.
 * Only fields the user actually edited in this session are retained (alongside
 * the baseline value they started from and the policy locks captured when the
 * draft began). Untouched fields continue to reflect live server reads and are
 * omitted on save so concurrent saves in another tab cannot overwrite each other.
 */
export type NotificationPreferencePatchDraft = {
  expectedLocks: NotificationLockValue[];
  categories: Partial<
    Record<NotificationCategory, NotificationCategoryDraftEdit>
  >;
  emailSecondaryRecipients?: NotificationBooleanEdit;
  emailLocale?: NotificationLocaleEdit;
};

export type NotificationPreferenceChoiceValue = {
  category: NotificationCategory;
  badgeEnabled: boolean;
  emailEnabled: boolean;
};

export type NotificationCategoryPatchPayload = {
  category: NotificationCategory;
  badgeEnabled?: boolean;
  emailEnabled?: boolean;
  expectedBadgeEnabled?: boolean;
  expectedEmailEnabled?: boolean;
};

export type SetNotificationPreferencesPayload = {
  categories: NotificationCategoryPatchPayload[];
  expectedLocks: NotificationLockValue[];
  emailSecondaryRecipients?: boolean;
  expectedEmailSecondaryRecipients?: boolean;
  emailLocale?: EmailLocale;
  expectedEmailLocale?: EmailLocale;
};

export function captureNotificationLocks(
  rows: readonly NotificationPreferenceRowSnapshot[],
): NotificationLockValue[] {
  return rows.map(({ category, badgeLocked, emailLocked }) => ({
    category,
    badgeLocked: badgeLocked ?? false,
    emailLocked: emailLocked ?? false,
  }));
}

function ensureDraft(
  data: NotificationPreferencesServerSnapshot,
  draft: NotificationPreferencePatchDraft | null,
): NotificationPreferencePatchDraft {
  if (draft) return draft;
  return {
    expectedLocks: captureNotificationLocks(data.categories),
    categories: {},
  };
}

/** Merge sparse user edits onto the latest authoritative server snapshot for rendering. */
export function resolveDisplayedNotificationPreferences(
  data: NotificationPreferencesServerSnapshot,
  draft: NotificationPreferencePatchDraft | null,
): {
  categories: NotificationPreferenceChoiceValue[];
  emailSecondaryRecipients: boolean;
  emailLocale: EmailLocale;
  expectedLocks: NotificationLockValue[];
} {
  return {
    categories: data.categories.map((row) => {
      const edit = draft?.categories[row.category];
      return {
        category: row.category,
        badgeEnabled: edit?.badgeEnabled
          ? edit.badgeEnabled.value
          : row.badgeEnabled,
        emailEnabled: edit?.emailEnabled
          ? edit.emailEnabled.value
          : row.emailEnabled,
      };
    }),
    emailSecondaryRecipients: draft?.emailSecondaryRecipients
      ? draft.emailSecondaryRecipients.value
      : data.emailSecondaryRecipients,
    emailLocale: draft?.emailLocale
      ? draft.emailLocale.value
      : normalizeEmailLocale(data.emailLocale),
    expectedLocks:
      draft?.expectedLocks ?? captureNotificationLocks(data.categories),
  };
}

export function editNotificationCategoryChannel(
  data: NotificationPreferencesServerSnapshot,
  draft: NotificationPreferencePatchDraft | null,
  category: NotificationCategory,
  channel: "badgeEnabled" | "emailEnabled",
  nextValue: boolean,
): NotificationPreferencePatchDraft {
  const base = ensureDraft(data, draft);
  const row = data.categories.find((item) => item.category === category);
  const liveServerValue = row?.[channel];
  const existingCategory = base.categories[category];
  const existingEdit = existingCategory?.[channel];

  const nextCategory: NotificationCategoryDraftEdit = {
    ...existingCategory,
  };
  if (liveServerValue !== undefined && nextValue === liveServerValue) {
    delete nextCategory[channel];
  } else {
    const baseline =
      existingEdit && existingEdit.baseline !== nextValue
        ? existingEdit.baseline
        : (liveServerValue ?? !nextValue);
    nextCategory[channel] = { value: nextValue, baseline };
  }

  const nextCategories = { ...base.categories };
  if (
    nextCategory.badgeEnabled === undefined &&
    nextCategory.emailEnabled === undefined
  ) {
    delete nextCategories[category];
  } else {
    nextCategories[category] = nextCategory;
  }

  return {
    ...base,
    categories: nextCategories,
  };
}

export function editNotificationCategoryChoice(
  data: NotificationPreferencesServerSnapshot,
  draft: NotificationPreferencePatchDraft | null,
  choice: NotificationPreferenceChoiceValue,
): NotificationPreferencePatchDraft {
  const displayed = resolveDisplayedNotificationPreferences(data, draft);
  const current = displayed.categories.find(
    (item) => item.category === choice.category,
  );
  let next = ensureDraft(data, draft);
  if (current?.badgeEnabled !== choice.badgeEnabled) {
    next = editNotificationCategoryChannel(
      data,
      next,
      choice.category,
      "badgeEnabled",
      choice.badgeEnabled,
    );
  }
  if (current?.emailEnabled !== choice.emailEnabled) {
    next = editNotificationCategoryChannel(
      data,
      next,
      choice.category,
      "emailEnabled",
      choice.emailEnabled,
    );
  }
  return next;
}

export function editNotificationCategoryBatch(
  data: NotificationPreferencesServerSnapshot,
  draft: NotificationPreferencePatchDraft | null,
  nextChoices: readonly NotificationPreferenceChoiceValue[],
): NotificationPreferencePatchDraft {
  const displayed = resolveDisplayedNotificationPreferences(data, draft);
  const displayedByCategory = new Map(
    displayed.categories.map((item) => [item.category, item]),
  );
  let next = ensureDraft(data, draft);
  for (const choice of nextChoices) {
    const current = displayedByCategory.get(choice.category);
    if (current?.badgeEnabled !== choice.badgeEnabled) {
      next = editNotificationCategoryChannel(
        data,
        next,
        choice.category,
        "badgeEnabled",
        choice.badgeEnabled,
      );
    }
    if (current?.emailEnabled !== choice.emailEnabled) {
      next = editNotificationCategoryChannel(
        data,
        next,
        choice.category,
        "emailEnabled",
        choice.emailEnabled,
      );
    }
    // Keep the running view updated so later entries for the same category in
    // one batch compose over earlier ones rather than comparing against stale state.
    displayedByCategory.set(choice.category, choice);
  }
  return next;
}

export function editSecondaryRecipients(
  data: NotificationPreferencesServerSnapshot,
  draft: NotificationPreferencePatchDraft | null,
  nextValue: boolean,
): NotificationPreferencePatchDraft {
  const base = ensureDraft(data, draft);
  const liveServerValue = data.emailSecondaryRecipients;
  if (nextValue === liveServerValue) {
    const next = { ...base };
    delete next.emailSecondaryRecipients;
    return next;
  }
  const existingEdit = base.emailSecondaryRecipients;
  const baseline =
    existingEdit && existingEdit.baseline !== nextValue
      ? existingEdit.baseline
      : liveServerValue;
  return {
    ...base,
    emailSecondaryRecipients: { value: nextValue, baseline },
  };
}

export function editEmailLocale(
  data: NotificationPreferencesServerSnapshot,
  draft: NotificationPreferencePatchDraft | null,
  rawNextLocale: string,
): NotificationPreferencePatchDraft {
  const base = ensureDraft(data, draft);
  const nextValue = normalizeEmailLocale(rawNextLocale);
  const liveServerValue = normalizeEmailLocale(data.emailLocale);
  if (nextValue === liveServerValue) {
    const next = { ...base };
    delete next.emailLocale;
    return next;
  }
  const existingEdit = base.emailLocale;
  const baseline =
    existingEdit && existingEdit.baseline !== nextValue
      ? existingEdit.baseline
      : liveServerValue;
  return {
    ...base,
    emailLocale: { value: nextValue, baseline },
  };
}

/**
 * Build the minimal per-field payload for `account.setNotificationPreferences`.
 * Gate/role/lock changes drop any stale edit to a now-unavailable channel rather
 * than turning an older draft into an unintended opt-in.
 */
export function buildSetNotificationPreferencesPayload(
  data: NotificationPreferencesServerSnapshot,
  draft: NotificationPreferencePatchDraft | null,
): SetNotificationPreferencesPayload {
  const expectedLocks =
    draft?.expectedLocks ?? captureNotificationLocks(data.categories);
  const categories: NotificationCategoryPatchPayload[] = [];

  for (const row of data.categories) {
    const edit = draft?.categories[row.category];
    if (!edit) continue;
    const allowed = row.permitted !== false;
    const canEditBadge = allowed && row.badgeAvailable && !row.badgeLocked;
    const canEditEmail = allowed && row.emailEditable && !row.emailLocked;

    const patch: NotificationCategoryPatchPayload = {
      category: row.category,
    };
    let changed = false;
    if (canEditBadge && edit.badgeEnabled !== undefined) {
      patch.badgeEnabled = edit.badgeEnabled.value;
      patch.expectedBadgeEnabled = edit.badgeEnabled.baseline;
      changed = true;
    }
    if (canEditEmail && edit.emailEnabled !== undefined) {
      patch.emailEnabled = edit.emailEnabled.value;
      patch.expectedEmailEnabled = edit.emailEnabled.baseline;
      changed = true;
    }
    if (changed) {
      categories.push(patch);
    }
  }

  return {
    expectedLocks,
    categories,
    ...(data.emailEnabled && draft?.emailSecondaryRecipients !== undefined
      ? {
          emailSecondaryRecipients: draft.emailSecondaryRecipients.value,
          expectedEmailSecondaryRecipients:
            draft.emailSecondaryRecipients.baseline,
        }
      : {}),
    ...(draft?.emailLocale !== undefined
      ? {
          emailLocale: draft.emailLocale.value,
          expectedEmailLocale: draft.emailLocale.baseline,
        }
      : {}),
  };
}
