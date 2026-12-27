/**
 * Shared helpers for coordinating the tutee `phone` and `preferredContact` fields.
 *
 * Keeping both columns preserves admin field configuration (`ProgramSettings.signupFields`),
 * ban matching, audit evidence, and historical snapshots while preventing the common
 * "text me" submission with no reachable phone number.
 */

export type ContactMethodPreset = "email" | "text" | "call" | "other";

const FULLWIDTH_ZERO = 0xff10;
const FULLWIDTH_NINE = 0xff19;

/** Extracts ASCII digits (including fullwidth CJK digits) from free text. */
export function extractPhoneDigits(value: string | null | undefined): string {
  if (!value) return "";
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code >= 48 && code <= 57) {
      out += ch;
    } else if (code >= FULLWIDTH_ZERO && code <= FULLWIDTH_NINE) {
      out += String.fromCharCode(code - FULLWIDTH_ZERO + 48);
    }
  }
  return out;
}

/** Returns true when a free-text value already appears to embed a phone number. */
export function hasPhoneNumberDigits(
  value: string | null | undefined,
): boolean {
  return extractPhoneDigits(value).length >= 7;
}

// Strip negated phone phrases — including compound ones like "no phone calls" or
// "don't call or text" — before checking whether a phone-based method is requested.
const EN_PHONE_WORD =
  "(?:text|texts|texting|sms|imessage|call|calls|calling|phone|ring|cell|mobile)";
const ZH_PHONE_WORD =
  "(?:发短信|發短信|短信|簡訊|打电话|打電話|致电|致電|电话|電話|手机|手機|通话|通話)";
const NEGATED_PHONE_PHRASE = new RegExp(
  `(?:\\b(?:don['’]?t|do\\s+not|never|no|not)\\s+${EN_PHONE_WORD}(?:(?:\\s+(?:or|and|nor|\\/)\\s+|\\s+)${EN_PHONE_WORD})*\\b|(?:不要|别|別|勿|请勿|請勿|无|無|没有|沒有)\\s*${ZH_PHONE_WORD}(?:\\s*(?:或|和|及|、|\\/)\\s*${ZH_PHONE_WORD})*)`,
  "gi",
);

// Covers phone/text/call terms across all 8 bundled locales plus Traditional Chinese.
const PHONE_METHOD_PATTERN =
  /(?:\b(?:text|texts|texting|sms|imessage|call|calls|calling|phone|cell|mobile|whatsapp|texto|appel(?:\s+t[eé]l[eé]phonique)?|appeler|t[eé]l[eé]phone|llamada(?:\s+telef[oó]nica)?|llamar(?:me)?|tel[eé]fono|mensaje(?:\s+de\s+texto)?|textnachricht|anruf(?:en)?|telefon(?:isch)?|handy)\b|(?:发短信|發短信|短信|簡訊|打电话|打電話|打给我|打給我|致电|致電|电话|電話|手机|手機|通话|通話|テキスト|携帯|문자|전화|휴대폰|μήνυμα|τηλεφωνικ[ήη]\s+κλήση|κλήση|τηλέφωνο))/i;

// Alternative channels that remain reachable even without a phone number on file.
const ALTERNATIVE_CHANNEL_PATTERN =
  /(?:\b(?:email|e-mail|mail|wechat|discord|slack|teams|qq|instagram|ig|snapchat|telegram|correo(?:\s+electr[oó]nico)?|courriel)\b|(?:邮箱|郵箱|邮件|郵件|微信|企微|钉钉|釘釘|メール|이메일|ηλ\.\s*ταχυδρομείο|ηλεκτρονικ[όο]\s+ταχυδρομείο))/i;

/**
 * Returns true when `preferredContact` asks staff to text or call the participant
 * without offering another non-phone contact channel.
 */
export function contactMentionsPhoneMethod(
  preferredContact: string | null | undefined,
  extraPhoneLabels?: readonly string[],
): boolean {
  const trimmed = preferredContact?.trim();
  if (!trimmed) return false;
  const cleaned = trimmed.replace(NEGATED_PHONE_PHRASE, " ");
  const normalizedCleaned = cleaned.toLowerCase();
  const matchesExtraLabel =
    extraPhoneLabels?.some((label) => {
      const normalized = label.trim().toLowerCase();
      return (
        normalized.length > 0 &&
        (normalizedCleaned === normalized ||
          normalizedCleaned.startsWith(`${normalized}:`) ||
          normalizedCleaned.startsWith(`${normalized}：`) ||
          normalizedCleaned.startsWith(`${normalized} `) ||
          normalizedCleaned.startsWith(`${normalized},`) ||
          normalizedCleaned.startsWith(`${normalized}，`) ||
          normalizedCleaned.startsWith(`${normalized}-`))
      );
    }) ?? false;
  if (matchesExtraLabel) return true;
  if (!PHONE_METHOD_PATTERN.test(cleaned)) return false;
  if (ALTERNATIVE_CHANNEL_PATTERN.test(cleaned)) return false;
  return true;
}

/**
 * Returns true when the participant's contact preference asks to be texted or called
 * but neither `phone` nor `preferredContact` contains a phone number.
 */
export function contactPreferenceMissingPhone(
  preferredContact: string | null | undefined,
  phone: string | null | undefined,
  extraPhoneLabels?: readonly string[],
): boolean {
  if (!contactMentionsPhoneMethod(preferredContact, extraPhoneLabels))
    return false;
  if (phone?.trim()) return false;
  return !hasPhoneNumberDigits(preferredContact);
}

const PRESET_PATTERNS: Record<Exclude<ContactMethodPreset, "other">, RegExp> = {
  email:
    /^(?:correo\s+electr[oó]nico|ηλ\.\s*ταχυδρομείο|ηλεκτρονικ[όο]\s+ταχυδρομείο|e-mail|email|courriel|邮箱|郵箱|邮件|郵件|メール|이메일)(?:\s*(?:[:：,，-]|—)\s*|\s+|$)/i,
  text: /^(?:mensaje\s+de\s+texto\s*\/\s*sms|sms\s*\/\s*textnachricht|sms\s*\/\s*texto|sms・テキスト|text\s*\/\s*sms|문자\s*\/\s*sms|μήνυμα\s*\/\s*sms|text\s+me|text|sms|imessage|发短信|發短信|短信|簡訊|문자)(?:\s*(?:[:：,，-]|—)\s*|\s+|$)/i,
  call: /^(?:llamada\s+telef[oó]nica|appel\s+t[eé]l[eé]phonique|τηλεφωνικ[ήη]\s+κλήση|phone\s+call|call\s+me|call|phone|anruf|打电话|打電話|电话|電話|전화)(?:\s*(?:[:：,，-]|—)\s*|\s+|$)/i,
};

/** Return the remainder of `trimmed` after a case-insensitive `rawLabel` prefix,
 * preserving exact UTF-16 indices even when Unicode case folding changes length (e.g. `İ` -> `i\u0307`). */
function sliceAfterCaseInsensitivePrefix(
  trimmed: string,
  rawLabel: string,
): string | null {
  const loweredLabel = rawLabel.trim().toLowerCase();
  if (!loweredLabel) return null;
  const loweredValue = trimmed.toLowerCase();
  if (!loweredValue.startsWith(loweredLabel)) return null;
  if (loweredValue === loweredLabel) return "";
  if (
    trimmed.length === loweredValue.length &&
    trimmed.slice(0, loweredLabel.length).toLowerCase() === loweredLabel
  ) {
    return trimmed.slice(loweredLabel.length);
  }
  let acc = 0;
  let index = 0;
  for (const ch of trimmed) {
    if (acc >= loweredLabel.length) break;
    acc += ch.toLowerCase().length;
    index += ch.length;
  }
  return trimmed.slice(0, index).toLowerCase() === loweredLabel
    ? trimmed.slice(index)
    : null;
}

function matchesLocalizedLabel(trimmed: string, label: string): boolean {
  const rest = sliceAfterCaseInsensitivePrefix(trimmed, label);
  if (rest === null) return false;
  if (rest === "") return true;
  return /^(?:\s*(?:[:：,，-]|—)\s*|\s+)/.test(rest);
}

/** Infers which quick-select contact method best matches an existing `preferredContact` string. */
export function detectContactMethodPreset(
  preferredContact: string | null | undefined,
  labels?: Record<Exclude<ContactMethodPreset, "other">, string>,
): ContactMethodPreset | null {
  const trimmed = preferredContact?.trim();
  if (!trimmed) return null;
  if (labels) {
    if (matchesLocalizedLabel(trimmed, labels.email)) return "email";
    if (matchesLocalizedLabel(trimmed, labels.text)) return "text";
    if (matchesLocalizedLabel(trimmed, labels.call)) return "call";
  }
  if (PRESET_PATTERNS.email.test(trimmed)) return "email";
  if (PRESET_PATTERNS.text.test(trimmed)) return "text";
  if (PRESET_PATTERNS.call.test(trimmed)) return "call";
  return "other";
}

/** Strips any leading localized or English preset label so switching methods preserves timing notes. */
function stripPresetPrefix(
  value: string,
  labels: Record<Exclude<ContactMethodPreset, "other">, string>,
): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  for (const label of Object.values(labels)) {
    const rest = sliceAfterCaseInsensitivePrefix(trimmed, label);
    if (rest === null) continue;
    if (rest === "") return "";
    const separatorMatch = /^(?:\s*(?:[:：,，-]|—)\s*|\s+)/.exec(rest);
    if (separatorMatch) {
      return rest.slice(separatorMatch[0].length).trim();
    }
  }
  for (const pattern of Object.values(PRESET_PATTERNS)) {
    const match = pattern.exec(trimmed);
    if (match) {
      return trimmed.slice(match[0].length).trim();
    }
  }
  return trimmed;
}

/**
 * Applies a quick-select contact method to the free-text `preferredContact` value while
 * keeping any timing or detail notes the participant already typed.
 */
export function applyContactMethodPreset(
  current: string,
  method: ContactMethodPreset,
  labels: Record<Exclude<ContactMethodPreset, "other">, string>,
): string {
  const existingNote = stripPresetPrefix(current, labels);
  if (method === "other") {
    return existingNote;
  }
  const label = labels[method].trim();
  if (!existingNote) return label;
  return `${label}: ${existingNote}`;
}

function nonEmptyText(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

/**
 * Formats the single-column `Contact` value used in period reports and CSV exports so a
 * stored phone number is never hidden behind a short preference like `"text me"`.
 */
export function formatSignupReportContact(entry: {
  preferredContact?: string | null;
  phone?: string | null;
  email?: string | null;
}): string | null {
  const preferred = nonEmptyText(entry.preferredContact);
  const phone = nonEmptyText(entry.phone);
  const email = nonEmptyText(entry.email);

  if (preferred && phone) {
    const phoneDigits = extractPhoneDigits(phone);
    const preferredDigits = extractPhoneDigits(preferred);
    const alreadyIncluded =
      preferred.toLowerCase().includes(phone.toLowerCase()) ||
      (phoneDigits.length >= 4 && preferredDigits.includes(phoneDigits));
    return alreadyIncluded ? preferred : `${preferred} (${phone})`;
  }
  return preferred ?? phone ?? email ?? null;
}
