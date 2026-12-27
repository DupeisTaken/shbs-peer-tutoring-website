import { z } from "zod";
import { isPlainRecord } from "./is-plain-record";
import {
  contactMentionsPhoneMethod,
  detectContactMethodPreset,
  hasPhoneNumberDigits,
  type ContactMethodPreset,
} from "./contact-preference";

export const BUILTIN_CONTACT_METHOD_IDS = [
  "email",
  "text",
  "call",
  "other",
] as const;

export type BuiltinContactMethodId =
  (typeof BUILTIN_CONTACT_METHOD_IDS)[number];

export function isBuiltinContactMethodId(
  id: string,
): id is BuiltinContactMethodId {
  return (BUILTIN_CONTACT_METHOD_IDS as readonly string[]).includes(id);
}

export const contactMethodOptionInputSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(60)
      .regex(/^[a-z0-9][a-z0-9_-]*$/i),
    /** Custom label. Built-in IDs ("email" | "text" | "call" | "other") may leave this blank to use the active locale default. */
    label: z.string().trim().max(60).default(""),
    requiresPhone: z.boolean().default(false),
    sample: z.string().trim().max(160).default(""),
  })
  .refine(
    (entry) => isBuiltinContactMethodId(entry.id) || entry.label.length > 0,
    {
      message: "Custom contact methods must have a label.",
      path: ["label"],
    },
  );

export type ContactMethodOption = z.infer<
  typeof contactMethodOptionInputSchema
>;

export const tuteeContactConfigInputSchema = z.object({
  methods: z
    .array(contactMethodOptionInputSchema)
    .min(1)
    .max(12)
    .refine(
      (methods) => {
        const ids = methods.map((m) => m.id.toLowerCase());
        return new Set(ids).size === ids.length;
      },
      { message: "Contact method IDs must be unique." },
    ),
  phoneSample: z.string().trim().max(80).default(""),
  contactSample: z.string().trim().max(160).default(""),
});

export type TuteeContactConfigInput = z.infer<
  typeof tuteeContactConfigInputSchema
>;

export type TuteeContactConfig = TuteeContactConfigInput & {
  version: number;
};

export const DEFAULT_TUTEE_CONTACT_METHODS: readonly ContactMethodOption[] = [
  { id: "email", label: "", requiresPhone: false, sample: "" },
  { id: "text", label: "", requiresPhone: true, sample: "" },
  { id: "call", label: "", requiresPhone: true, sample: "" },
  { id: "other", label: "", requiresPhone: false, sample: "" },
];

export const DEFAULT_TUTEE_CONTACT_CONFIG: TuteeContactConfig = {
  version: 0,
  methods: DEFAULT_TUTEE_CONTACT_METHODS.map((m) => ({ ...m })),
  phoneSample: "",
  contactSample: "",
};

/**
 * Reads `ProgramSettings.signupFields.tuteeContact`, falling back safely to built-in
 * defaults whenever the stored JSON is absent, legacy, or malformed.
 */
export function tuteeContactConfig(
  signupFieldsValue: unknown,
): TuteeContactConfig {
  const root = isPlainRecord(signupFieldsValue) ? signupFieldsValue : null;
  const raw =
    root && Object.hasOwn(root, "tuteeContact") ? root.tuteeContact : undefined;
  if (!isPlainRecord(raw)) {
    return {
      version: 0,
      methods: DEFAULT_TUTEE_CONTACT_METHODS.map((m) => ({ ...m })),
      phoneSample: "",
      contactSample: "",
    };
  }
  const versionRaw = Object.hasOwn(raw, "version") ? raw.version : undefined;
  const version =
    typeof versionRaw === "number" &&
    Number.isSafeInteger(versionRaw) &&
    versionRaw >= 0
      ? versionRaw === 0
        ? 0
        : versionRaw
      : 0;
  const rawMethods = Object.hasOwn(raw, "methods") ? raw.methods : undefined;
  const rawPhoneSample = Object.hasOwn(raw, "phoneSample")
    ? raw.phoneSample
    : undefined;
  const rawContactSample = Object.hasOwn(raw, "contactSample")
    ? raw.contactSample
    : undefined;
  const parsed = tuteeContactConfigInputSchema.safeParse({
    methods: rawMethods,
    phoneSample: typeof rawPhoneSample === "string" ? rawPhoneSample : "",
    contactSample:
      typeof rawContactSample === "string" ? rawContactSample : "",
  });
  if (!parsed.success) {
    return {
      version,
      methods: DEFAULT_TUTEE_CONTACT_METHODS.map((m) => ({ ...m })),
      phoneSample:
        typeof rawPhoneSample === "string"
          ? rawPhoneSample.trim().slice(0, 80)
          : "",
      contactSample:
        typeof rawContactSample === "string"
          ? rawContactSample.trim().slice(0, 160)
          : "",
    };
  }
  return {
    version,
    ...parsed.data,
  };
}

export type ResolvedContactMethod = {
  id: string;
  label: string;
  requiresPhone: boolean;
  sample: string;
  isOther: boolean;
};

/**
 * Resolves configured methods against the active locale's fallback labels for built-in
 * presets (`email`, `text`, `call`, `other`). Custom labels always win verbatim.
 */
export function resolveContactMethods(
  config: Pick<TuteeContactConfig, "methods">,
  builtinLabels: Record<BuiltinContactMethodId, string>,
): ResolvedContactMethod[] {
  return config.methods.map((method) => {
    const label =
      method.label.trim() ||
      (isBuiltinContactMethodId(method.id)
        ? builtinLabels[method.id]
        : method.id);
    return {
      id: method.id,
      label,
      requiresPhone: method.requiresPhone,
      sample: method.sample.trim(),
      isOther: method.id === "other",
    };
  });
}

function matchesLabelPrefix(trimmed: string, label: string): string | null {
  const cleanLabel = label.trim();
  const normalizedLabel = cleanLabel.toLowerCase();
  if (!normalizedLabel) return null;
  const normalized = trimmed.toLowerCase();
  if (normalized === normalizedLabel) return "";
  if (!normalized.startsWith(normalizedLabel)) return null;
  let cutIndex = cleanLabel.length;
  if (trimmed.slice(0, cutIndex).toLowerCase() !== normalizedLabel) {
    let folded = "";
    cutIndex = 0;
    for (const ch of trimmed) {
      folded += ch.toLowerCase();
      cutIndex += ch.length;
      if (folded.length >= normalizedLabel.length) break;
    }
    if (folded !== normalizedLabel) return null;
  }
  const rest = trimmed.slice(cutIndex);
  const sep = /^(?:\s*(?:[:：,，-]|—)\s*|\s+)/.exec(rest);
  if (!sep) return null;
  return rest.slice(sep[0].length).trim();
}

function sortMethodsLongestLabelFirst(
  methods: readonly ResolvedContactMethod[],
): ResolvedContactMethod[] {
  return [...methods]
    .filter((method) => !method.isOther)
    .sort((a, b) => b.label.trim().length - a.label.trim().length);
}

/**
 * Detects which configured contact method best matches a participant's `preferredContact`
 * text (checking longest custom labels first to avoid prefix shadowing, then built-in presets).
 */
export function detectConfiguredContactMethod(
  preferredContact: string | null | undefined,
  methods: readonly ResolvedContactMethod[],
  builtinLabels?: Record<Exclude<ContactMethodPreset, "other">, string>,
): string | null {
  const trimmed = preferredContact?.trim();
  if (!trimmed) return null;
  for (const method of sortMethodsLongestLabelFirst(methods)) {
    if (matchesLabelPrefix(trimmed, method.label) !== null) {
      return method.id;
    }
  }
  const preset = detectContactMethodPreset(trimmed, builtinLabels);
  if (preset && methods.some((m) => m.id === preset)) {
    return preset;
  }
  if (methods.some((m) => m.isOther)) {
    return "other";
  }
  return null;
}

/**
 * Strips any leading label belonging to one of the configured methods (longest label first,
 * or a built-in cross-locale preset) so switching methods preserves timing/handle notes.
 */
export function stripConfiguredContactMethodPrefix(
  value: string,
  methods: readonly ResolvedContactMethod[],
): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  for (const method of sortMethodsLongestLabelFirst(methods)) {
    const remainder = matchesLabelPrefix(trimmed, method.label);
    if (remainder !== null) return remainder;
  }
  // Fallback for legacy/cross-locale built-in prefixes like "SMS / Texto: ...".
  const presetMatch =
    /^(?:correo\s+electr[oó]nico|ηλ\.\s*ταχυδρομείο|ηλεκτρονικ[όο]\s+ταχυδρομείο|mensaje\s+de\s+texto\s*\/\s*sms|sms\s*\/\s*textnachricht|sms\s*\/\s*texto|sms・テキスト|text\s*\/\s*sms|문자\s*\/\s*sms|μήνυμα\s*\/\s*sms|llamada\s+telef[oó]nica|appel\s+t[eé]l[eé]phonique|τηλεφωνικ[ήη]\s+κλήση|phone\s+call|e-mail|email|courriel|text\s+me|text|sms|imessage|call\s+me|call|phone|anruf|发短信|發短信|短信|簡訊|打电话|打電話|电话|電話|邮箱|郵箱|邮件|郵件|メール|이메일|문자|전화)(?:\s*(?:[:：,，-]|—)\s*|\s+|$)/i.exec(
      trimmed,
    );
  if (presetMatch) {
    return trimmed.slice(presetMatch[0].length).trim();
  }
  return trimmed;
}

/**
 * Applies a selected admin-configured method to the free-text `preferredContact` draft
 * while preserving any trailing timing or detail notes.
 */
export function applyConfiguredContactMethod(
  current: string,
  method: ResolvedContactMethod,
  allMethods: readonly ResolvedContactMethod[],
): string {
  const existingNote = stripConfiguredContactMethodPrefix(current, allMethods);
  if (method.isOther) {
    return existingNote;
  }
  const label = method.label.trim();
  if (!existingNote) return label;
  return `${label}: ${existingNote}`;
}

/** Returns labels of all configured non-"other" methods marked `requiresPhone: true`. */
export function configuredPhoneMethodLabels(
  methods: readonly ResolvedContactMethod[],
): string[] {
  return methods
    .filter((m) => m.requiresPhone && !m.isOther)
    .map((m) => m.label);
}

/**
 * Evaluates whether the current `preferredContact` requires a phone number given both
 * the admin-configured `requiresPhone` methods and built-in cross-locale phone detection.
 *
 * Honors explicit admin `requiresPhone` overrides in both directions:
 * - Any selected method (including `"other"` for unmatched free-text entries) with
 *   `requiresPhone: true` requires a phone number.
 * - A selected non-"other" method with `requiresPhone: false` only requires a phone number
 *   if the trailing note (after stripping the method label) independently asks for a text/call.
 * - A selected `"other"` method with `requiresPhone: false` falls back to free-text phone detection.
 * - Empty `preferredContact` never forces a phone number on its own.
 */
export function configuredContactRequiresPhone(
  preferredContact: string | null | undefined,
  methods: readonly ResolvedContactMethod[],
  selectedMethodId?: string | null,
): boolean {
  const trimmed = preferredContact?.trim();
  if (!trimmed) return false;
  const matchedId =
    selectedMethodId ?? detectConfiguredContactMethod(trimmed, methods);
  const selected = matchedId
    ? methods.find((m) => m.id === matchedId)
    : undefined;
  if (selected) {
    if (selected.requiresPhone) return true;
    if (!selected.isOther) {
      const remainder = stripConfiguredContactMethodPrefix(trimmed, methods);
      if (!remainder) return false;
      return contactMentionsPhoneMethod(
        remainder,
        configuredPhoneMethodLabels(methods),
      );
    }
  }
  return contactMentionsPhoneMethod(
    trimmed,
    configuredPhoneMethodLabels(methods),
  );
}

const DEFAULT_BUILTIN_CONTACT_LABELS: Record<BuiltinContactMethodId, string> = {
  email: "Email",
  text: "Text / SMS",
  call: "Phone Call",
  other: "Other",
};

/**
 * Builds a reusable predicate equivalent to `missingPhoneForStoredContact(..., config)`,
 * resolving, sorting, and indexing configured methods once for bulk roster/request loops.
 */
export function createMissingPhoneChecker(
  config: Pick<TuteeContactConfig, "methods">,
): (
  preferredContact: string | null | undefined,
  phone: string | null | undefined,
) => boolean {
  const resolved = resolveContactMethods(
    config,
    DEFAULT_BUILTIN_CONTACT_LABELS,
  );
  const byId = new Map(resolved.map((m) => [m.id, m]));
  const sortedNonOther = sortMethodsLongestLabelFirst(resolved);
  const hasOther = resolved.some((m) => m.isOther);
  const phoneLabels = configuredPhoneMethodLabels(resolved);

  return (preferredContact, phone) => {
    if (phone?.trim()) return false;
    const trimmed = preferredContact?.trim();
    if (!trimmed) return false;
    if (hasPhoneNumberDigits(trimmed)) return false;

    let matchedId: string | null = null;
    let matchedRemainder: string | null = null;
    for (const method of sortedNonOther) {
      const remainder = matchesLabelPrefix(trimmed, method.label);
      if (remainder !== null) {
        matchedId = method.id;
        matchedRemainder = remainder;
        break;
      }
    }
    if (matchedId === null) {
      const preset = detectContactMethodPreset(trimmed);
      if (preset && byId.has(preset)) {
        matchedId = preset;
      } else if (hasOther) {
        matchedId = "other";
      }
    }
    const selected = matchedId ? byId.get(matchedId) : undefined;
    if (selected) {
      if (selected.requiresPhone) return true;
      if (!selected.isOther) {
        const remainder =
          matchedRemainder ??
          stripConfiguredContactMethodPrefix(trimmed, resolved);
        if (!remainder) return false;
        return contactMentionsPhoneMethod(remainder, phoneLabels);
      }
    }
    return contactMentionsPhoneMethod(trimmed, phoneLabels);
  };
}

/**
 * Server-side / locale-independent check for whether a stored `preferredContact` asks
 * for a phone-based channel (including admin-defined `requiresPhone: true` custom methods)
 * with no phone number stored or embedded.
 */
export function missingPhoneForStoredContact(
  preferredContact: string | null | undefined,
  phone: string | null | undefined,
  config: Pick<TuteeContactConfig, "methods">,
): boolean {
  if (phone?.trim()) return false;
  const trimmed = preferredContact?.trim();
  if (!trimmed) return false;
  if (hasPhoneNumberDigits(trimmed)) return false;
  const resolved = resolveContactMethods(
    config,
    DEFAULT_BUILTIN_CONTACT_LABELS,
  );
  return configuredContactRequiresPhone(trimmed, resolved);
}

/** Generates a URL/schema-safe custom method ID from an admin-entered label. */
export function createCustomContactMethodId(
  label: string,
  existingIds: readonly string[],
): string {
  const used = new Set(existingIds.map((id) => id.toLowerCase()));
  const base =
    label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "method";
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `method-${Date.now()}`;
}
