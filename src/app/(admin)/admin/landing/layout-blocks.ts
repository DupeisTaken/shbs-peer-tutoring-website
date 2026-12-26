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

function richTextLeaf(text: string): LeafBlock {
  return {
    id: newBlockId(),
    type: "RICH_TEXT",
    align: "center",
    text: { en: text },
  };
}

/** Predefined block stacks the editor can drop in at once. */
export function makePreset(name: string): Block[] {
  if (name === "cta") {
    return [
      {
        id: newBlockId(),
        type: "RICH_TEXT",
        align: "center",
        text: { en: "## Ready to get started?" },
      },
      {
        id: newBlockId(),
        type: "BUTTONS",
        align: "center",
        buttons: [
          {
            label: { en: "Request a tutor" },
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
          [richTextLeaf("**Card one**\n\nA short description.")],
          [richTextLeaf("**Card two**\n\nA short description.")],
          [richTextLeaf("**Card three**\n\nA short description.")],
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
