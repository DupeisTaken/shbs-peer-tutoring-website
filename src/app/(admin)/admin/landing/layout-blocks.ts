import {
  type Block,
  type LeafBlock,
  type CONTENT_BLOCK_TYPES,
} from "~/lib/page-blocks";

export function newBlockId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto)
    return crypto.randomUUID();
  return `b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
}

/** Which editor tab owns a system block's content. */
export const SYSTEM_BLOCK_TAB: Record<string, string> = {
  HERO: "content",
  FEATURES: "content",
  SECTIONS: "sections",
  NEWS: "news",
};

export function makeContentBlock(
  type: (typeof CONTENT_BLOCK_TYPES)[number],
): LeafBlock {
  switch (type) {
    case "IMAGE":
      return { id: newBlockId(), type: "IMAGE", imageId: "", width: "wide" };
    case "BUTTONS":
      return {
        id: newBlockId(),
        type: "BUTTONS",
        align: "left",
        buttons: [{ label: {}, href: "", style: "primary" }],
      };
    case "RICH_TEXT":
    default:
      return { id: newBlockId(), type: "RICH_TEXT", align: "left", text: {} };
  }
}

export function makeColumnsBlock(count: number): Block {
  const n = Math.min(4, Math.max(1, count));
  return {
    id: newBlockId(),
    type: "COLUMNS",
    columns: Array.from({ length: n }, () => [] as LeafBlock[]),
  };
}

export type PresetCopy = {
  ctaHeading: string;
  ctaButton: string;
  cardOne: string;
  cardTwo: string;
  cardThree: string;
};

const PRESET_DEFAULTS_BY_LOCALE: Record<string, PresetCopy> = {
  en: {
    ctaHeading: "## Ready to Get Started?",
    ctaButton: "Request a Tutor",
    cardOne: "**Card One**\n\nA short description.",
    cardTwo: "**Card Two**\n\nA short description.",
    cardThree: "**Card Three**\n\nA short description.",
  },
  zh: {
    ctaHeading: "## 准备好开始了吗？",
    ctaButton: "申请辅导伙伴",
    cardOne: "**卡片一**\n\n简短介绍。",
    cardTwo: "**卡片二**\n\n简短介绍。",
    cardThree: "**卡片三**\n\n简短介绍。",
  },
  es: {
    ctaHeading: "## ¿Listo para empezar?",
    ctaButton: "Solicitar un tutor",
    cardOne: "**Tarjeta uno**\n\nUna breve descripción.",
    cardTwo: "**Tarjeta dos**\n\nUna breve descripción.",
    cardThree: "**Tarjeta tres**\n\nUna breve descripción.",
  },
  fr: {
    ctaHeading: "## Prêt à commencer ?",
    ctaButton: "Demander un tuteur",
    cardOne: "**Carte un**\n\nUne courte description.",
    cardTwo: "**Carte deux**\n\nUne courte description.",
    cardThree: "**Carte trois**\n\nUne courte description.",
  },
  de: {
    ctaHeading: "## Bereit loszulegen?",
    ctaButton: "Tutor anfragen",
    cardOne: "**Karte eins**\n\nEine kurze Beschreibung.",
    cardTwo: "**Karte zwei**\n\nEine kurze Beschreibung.",
    cardThree: "**Karte drei**\n\nEine kurze Beschreibung.",
  },
  ja: {
    ctaHeading: "## はじめる準備はできましたか？",
    ctaButton: "チューターを申し込む",
    cardOne: "**カード 1**\n\n簡単な説明文。",
    cardTwo: "**カード 2**\n\n簡単な説明文。",
    cardThree: "**カード 3**\n\n簡単な説明文。",
  },
  ko: {
    ctaHeading: "## 시작할 준비가 되셨나요?",
    ctaButton: "튜터 신청하기",
    cardOne: "**카드 1**\n\n간단한 설명입니다.",
    cardTwo: "**카드 2**\n\n간단한 설명입니다.",
    cardThree: "**카드 3**\n\n간단한 설명입니다.",
  },
  el: {
    ctaHeading: "## Έτοιμοι να ξεκινήσετε;",
    ctaButton: "Αίτημα βοηθού",
    cardOne: "**Κάρτα ένα**\n\nΜια σύντομη περιγραφή.",
    cardTwo: "**Κάρτα δύο**\n\nΜια σύντομη περιγραφή.",
    cardThree: "**Κάρτα τρία**\n\nΜια σύντομη περιγραφή.",
  },
};

function resolvePresetCopy(
  locale: string,
  uiLocale?: string,
  uiCopy?: PresetCopy,
): PresetCopy {
  const normalized = locale.trim().toLowerCase();
  const normalizedUi = uiLocale?.trim().toLowerCase();
  if (uiCopy && normalizedUi && normalized === normalizedUi) {
    return uiCopy;
  }
  const primary = normalized.split(/[-_]/)[0] ?? "";
  if (Object.hasOwn(PRESET_DEFAULTS_BY_LOCALE, normalized)) {
    return PRESET_DEFAULTS_BY_LOCALE[normalized]!;
  }
  if (Object.hasOwn(PRESET_DEFAULTS_BY_LOCALE, primary)) {
    return PRESET_DEFAULTS_BY_LOCALE[primary]!;
  }
  return PRESET_DEFAULTS_BY_LOCALE.en!;
}

function richTextLeaf(text: string, locale: string): LeafBlock {
  return {
    id: newBlockId(),
    type: "RICH_TEXT",
    align: "center",
    text: { [locale]: text },
  };
}

/** Predefined block stacks the editor can drop in at once. */
export function makePreset(
  name: string,
  locale: string,
  uiCopy?: PresetCopy,
  uiLocale?: string,
): Block[] {
  const copy = resolvePresetCopy(locale, uiLocale, uiCopy);
  if (name === "cta") {
    return [
      {
        id: newBlockId(),
        type: "RICH_TEXT",
        align: "center",
        text: { [locale]: copy.ctaHeading },
      },
      {
        id: newBlockId(),
        type: "BUTTONS",
        align: "center",
        buttons: [
          {
            label: { [locale]: copy.ctaButton },
            href: "/tutee",
            style: "primary",
          },
        ],
      },
    ];
  }
  if (name === "cards3") {
    return [
      {
        id: newBlockId(),
        type: "COLUMNS",
        card: true,
        columns: [
          [richTextLeaf(copy.cardOne, locale)],
          [richTextLeaf(copy.cardTwo, locale)],
          [richTextLeaf(copy.cardThree, locale)],
        ],
      },
    ];
  }
  return [];
}

export function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  for (const key of Object.keys(aObj)) {
    const av = aObj[key];
    const bv = bObj[key];
    if (av === undefined && bv === undefined) continue;
    if (!jsonValuesEqual(av, bv)) return false;
  }
  for (const key of Object.keys(bObj)) {
    if (bObj[key] !== undefined && aObj[key] === undefined) return false;
  }
  return true;
}
